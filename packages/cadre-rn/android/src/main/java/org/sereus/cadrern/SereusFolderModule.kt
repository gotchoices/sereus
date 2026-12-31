package org.sereus.cadrern

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.MediaStore
import android.util.Log
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import java.io.File
import java.util.concurrent.Executors

/**
 * The Sereus folder on Android (docs/design/cadre-client-folder-access.md → "Android", "Platform
 * code"): create Documents/org-sereus through MediaStore, open the tree picker inside it, keep the
 * persisted grant, and list, read, create and remove files through the Storage Access Framework.
 * File work runs on one background thread.
 */
class SereusFolderModule(private val context: ReactApplicationContext) : NativeSereusFolderSpec(context) {
  companion object {
    const val NAME = NativeSereusFolderSpec.NAME
    private const val PICK_REQUEST = 0x5e7e
    private const val PREFS = "org.sereus.folder"
    private const val TREE_KEY = "tree"
    private const val EXTERNAL_STORAGE = "com.android.externalstorage.documents"
  }

  private val worker = Executors.newSingleThreadExecutor()
  private var pending: Promise? = null

  private val prefs get() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
  private val resolver get() = context.contentResolver

  private val activityListener: ActivityEventListener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != PICK_REQUEST) return
      val promise = pending ?: return
      pending = null
      val tree = data?.data
      if (resultCode != Activity.RESULT_OK || tree == null) return promise.resolve(null)
      work(promise) { keep(tree) }
    }
  }

  init {
    context.addActivityEventListener(activityListener)
  }

  override fun invalidate() {
    context.removeActivityEventListener(activityListener)
    worker.shutdown()
    super.invalidate()
  }

  /** Run file work off the JS thread and settle the promise with its result or its error. */
  private fun work(promise: Promise, body: () -> Any?) {
    worker.execute {
      try {
        promise.resolve(body())
      } catch (e: Exception) {
        promise.reject("E_SEREUS_FOLDER", e.message ?: e.javaClass.simpleName, e)
      }
    }
  }

  // ---- access

  private fun treeUri(): Uri? = prefs.getString(TREE_KEY, null)?.let(Uri::parse)

  private fun requireTree(): Uri = treeUri() ?: throw IllegalStateException("No folder picked")

  override fun accessState(promise: Promise) = work(promise) {
    val tree = treeUri() ?: return@work "none"
    val held = resolver.persistedUriPermissions.any { it.uri == tree && it.isReadPermission && it.isWritePermission }
    if (held && displayNameOf(rootDocument(tree)) != null) "granted" else "lost"
  }

  override fun folderName(promise: Promise) = work(promise) {
    treeUri()?.let { displayNameOf(rootDocument(it)) }
  }

  override fun forget(promise: Promise) = work(promise) {
    treeUri()?.let {
      try {
        resolver.releasePersistableUriPermission(it, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
      } catch (e: SecurityException) {
        Log.w(NAME, "The folder grant was already gone", e)
      }
    }
    prefs.edit().remove(TREE_KEY).apply()
    null
  }

  private fun keep(tree: Uri): String? {
    resolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    prefs.edit().putString(TREE_KEY, tree.toString()).apply()
    return displayNameOf(rootDocument(tree))
  }

  // ---- the default folder and the picker

  /** Create Documents/<folder> with its marker, without asking (Android 10 and later). */
  override fun prepareDefault(folderName: String, markerName: String, markerText: String, promise: Promise) = work(promise) {
    val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS), folderName)
    if (dir.isDirectory) return@work true
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return@work false
    val values = ContentValues().apply {
      put(MediaStore.MediaColumns.DISPLAY_NAME, markerName)
      put(MediaStore.MediaColumns.MIME_TYPE, "application/json")
      put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DOCUMENTS}/$folderName")
    }
    val uri = resolver.insert(MediaStore.Files.getContentUri("external"), values) ?: return@work false
    resolver.openOutputStream(uri)?.use { it.write(markerText.toByteArray()) }
    true
  }

  /** Open the tree picker inside Documents/<folder>; the folder's name, or null when cancelled. */
  override fun pick(defaultFolderName: String, promise: Promise) {
    val activity = currentActivity ?: return promise.reject("E_SEREUS_FOLDER", "No activity to start the picker from")
    if (pending != null) return promise.reject("E_SEREUS_FOLDER", "A pick is already open")
    pending = promise
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        putExtra(DocumentsContract.EXTRA_INITIAL_URI, DocumentsContract.buildDocumentUri(EXTERNAL_STORAGE, "primary:${Environment.DIRECTORY_DOCUMENTS}/$defaultFolderName"))
      }
    }
    activity.startActivityForResult(intent, PICK_REQUEST)
  }

  // ---- files

  private fun rootDocument(tree: Uri): Uri = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))

  /** A document's name, or null when it cannot be read: the folder deleted, moved or no longer granted. */
  private fun displayNameOf(document: Uri): String? = try {
    resolver.query(document, arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { if (it.moveToFirst()) it.getString(0) else null }
  } catch (e: Exception) {
    Log.i(NAME, "Folder document unreadable: $document", e)
    null
  }

  /** One child of a directory document: its id, name, MIME type and size. */
  private data class Child(val id: String, val name: String, val mime: String, val size: Long)

  private fun children(tree: Uri, parentId: String): List<Child> {
    val uri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
    val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE)
    val result = mutableListOf<Child>()
    resolver.query(uri, columns, null, null, null)?.use { c ->
      while (c.moveToNext()) result.add(Child(c.getString(0), c.getString(1), c.getString(2), if (c.isNull(3)) 0 else c.getLong(3)))
    }
    return result
  }

  /** The document id of a kind's subfolder (`""`: the folder itself), creating it when asked. */
  private fun kindDirectory(tree: Uri, kind: String, create: Boolean): String? {
    val rootId = DocumentsContract.getTreeDocumentId(tree)
    if (kind.isEmpty()) return rootId
    children(tree, rootId).firstOrNull { it.name == kind && it.mime == Document.MIME_TYPE_DIR }?.let { return it.id }
    if (!create) return null
    val made = DocumentsContract.createDocument(resolver, DocumentsContract.buildDocumentUriUsingTree(tree, rootId), Document.MIME_TYPE_DIR, kind)
      ?: throw IllegalStateException("Could not create $kind")
    return DocumentsContract.getDocumentId(made)
  }

  private fun files(tree: Uri, kind: String): List<Child> {
    val dir = kindDirectory(tree, kind, create = false) ?: return emptyList()
    return children(tree, dir).filter { it.mime != Document.MIME_TYPE_DIR }
  }

  override fun listFiles(kind: String, promise: Promise) = work(promise) {
    Arguments.fromList(files(requireTree(), kind).map { it.name })
  }

  override fun readFile(kind: String, name: String, maxBytes: Double, promise: Promise) = work(promise) {
    val tree = requireTree()
    val file = files(tree, kind).firstOrNull { it.name == name } ?: return@work null
    if (file.size > maxBytes) return@work null
    resolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree, file.id))?.use { String(it.readBytes()) }
  }

  /** Create a new file; false when the name is taken, or when the provider gave the file another name. */
  override fun createFile(kind: String, name: String, text: String, promise: Promise) = work(promise) {
    val tree = requireTree()
    val dir = kindDirectory(tree, kind, create = true)!!
    if (children(tree, dir).any { it.name == name }) return@work false
    val parent = DocumentsContract.buildDocumentUriUsingTree(tree, dir)
    val made = DocumentsContract.createDocument(resolver, parent, "application/octet-stream", name)
      ?: throw IllegalStateException("Could not create $kind/$name")
    if (displayNameOf(made) != name) {
      DocumentsContract.deleteDocument(resolver, made)
      return@work false
    }
    resolver.openOutputStream(made)?.use { it.write(text.toByteArray()) }
    true
  }

  override fun removeFile(kind: String, name: String, promise: Promise) = work(promise) {
    val tree = requireTree()
    files(tree, kind).firstOrNull { it.name == name }?.let {
      DocumentsContract.deleteDocument(resolver, DocumentsContract.buildDocumentUriUsingTree(tree, it.id))
    }
    null
  }
}
