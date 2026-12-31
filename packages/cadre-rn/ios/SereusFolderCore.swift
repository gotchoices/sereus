import Foundation
import UIKit
import UniformTypeIdentifiers

/// The Sereus folder on iOS: pick a folder as a part-height sheet, keep a bookmark to it, and read
/// and write files in it under security-scoped access and file coordination
/// (docs/design/cadre-client-folder-access.md → "iOS", "Platform code"). File work runs on a
/// serial queue; every completion is called once.
@objc(SereusFolderCore)
public final class SereusFolderCore: NSObject {
  private static let bookmarkKey = "org.sereus.folder.bookmark"
  private let queue = DispatchQueue(label: "org.sereus.folder")
  private var pickDelegate: PickDelegate?

  // MARK: access

  /// `granted`, `none` (never picked) or `lost` (the bookmark no longer resolves to a reachable folder).
  @objc public func accessState(_ completion: @escaping (String) -> Void) {
    queue.async {
      guard UserDefaults.standard.data(forKey: Self.bookmarkKey) != nil else { return completion("none") }
      let reachable = (try? self.withFolder { url in try url.checkResourceIsReachable() }) ?? false
      completion(reachable ? "granted" : "lost")
    }
  }

  @objc public func folderName(_ completion: @escaping (String?) -> Void) {
    queue.async { completion((try? self.resolve())?.url.lastPathComponent) }
  }

  @objc public func forget(_ completion: @escaping () -> Void) {
    queue.async {
      UserDefaults.standard.removeObject(forKey: Self.bookmarkKey)
      completion()
    }
  }

  // MARK: pick

  /// Present the folder picker over `controller`, a little over half the height with the app's
  /// screen above it left undimmed, so the app keeps its steps in view. The picked folder's name,
  /// or nil when cancelled.
  @objc public func pick(from controller: UIViewController, completion: @escaping (String?, Error?) -> Void) {
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
    picker.allowsMultipleSelection = false
    let delegate = PickDelegate { [weak self] url in
      guard let self else { return completion(nil, nil) }
      self.pickDelegate = nil
      guard let url else { return completion(nil, nil) }
      self.queue.async {
        do { completion(try self.keep(url), nil) } catch { completion(nil, error) }
      }
    }
    pickDelegate = delegate
    picker.delegate = delegate
    picker.modalPresentationStyle = .pageSheet
    if let sheet = picker.sheetPresentationController {
      if #available(iOS 16.0, *) {
        let partial = UISheetPresentationController.Detent.Identifier("org.sereus.partial")
        sheet.detents = [.custom(identifier: partial) { context in context.maximumDetentValue * 0.62 }, .large()]
        sheet.largestUndimmedDetentIdentifier = partial
      } else {
        sheet.detents = [.medium(), .large()]
        sheet.largestUndimmedDetentIdentifier = .medium
      }
      sheet.prefersGrabberVisible = true
    }
    controller.present(picker, animated: true)
  }

  /// Make and store the bookmark while the picker's scope is open; the folder's name.
  private func keep(_ url: URL) throws -> String {
    let opened = url.startAccessingSecurityScopedResource()
    defer { if opened { url.stopAccessingSecurityScopedResource() } }
    let bookmark = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
    UserDefaults.standard.set(bookmark, forKey: Self.bookmarkKey)
    return url.lastPathComponent
  }

  // MARK: files

  @objc public func list(_ kind: String, completion: @escaping ([String]?, Error?) -> Void) {
    run(completion) { folder in
      let dir = self.directory(folder, kind)
      guard FileManager.default.fileExists(atPath: dir.path) else { return [] }
      return try self.coordinatedRead(dir) { url in
        try FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: [.isDirectoryKey])
          .filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) != true }
          .map { $0.lastPathComponent }
      }
    }
  }

  @objc public func read(_ kind: String, name: String, maxBytes: Int, completion: @escaping (String?, Error?) -> Void) {
    run(completion) { folder in
      let file = self.directory(folder, kind).appendingPathComponent(name)
      guard FileManager.default.fileExists(atPath: file.path) else { return nil }
      return try self.coordinatedRead(file) { url -> String? in
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size <= maxBytes else { return nil }
        return String(decoding: try Data(contentsOf: url), as: UTF8.self)
      }
    }
  }

  /// Create a new file; false when the name is taken.
  @objc public func create(_ kind: String, name: String, text: String, completion: @escaping (NSNumber?, Error?) -> Void) {
    run(completion) { folder in
      let dir = self.directory(folder, kind)
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let file = dir.appendingPathComponent(name)
      if FileManager.default.fileExists(atPath: file.path) { return NSNumber(value: false) }
      try self.coordinatedWrite(file) { url in try Data(text.utf8).write(to: url, options: .withoutOverwriting) }
      return NSNumber(value: true)
    }
  }

  @objc public func remove(_ kind: String, name: String, completion: @escaping (Error?) -> Void) {
    run({ (_: NSNumber?, error: Error?) in completion(error) }) { folder in
      let file = self.directory(folder, kind).appendingPathComponent(name)
      if FileManager.default.fileExists(atPath: file.path) {
        try self.coordinatedWrite(file, options: .forDeleting) { url in try FileManager.default.removeItem(at: url) }
      }
      return NSNumber(value: true)
    }
  }

  // MARK: helpers

  private func directory(_ folder: URL, _ kind: String) -> URL {
    kind.isEmpty ? folder : folder.appendingPathComponent(kind, isDirectory: true)
  }

  private func resolve() throws -> (url: URL, stale: Bool)? {
    guard let data = UserDefaults.standard.data(forKey: Self.bookmarkKey) else { return nil }
    var stale = false
    let url = try URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale)
    return (url, stale)
  }

  /// Run `body` with the folder open; a stale bookmark is renewed while the scope is open.
  private func withFolder<T>(_ body: (URL) throws -> T) throws -> T {
    guard let (url, stale) = try resolve() else {
      throw NSError(domain: "SereusFolder", code: 1, userInfo: [NSLocalizedDescriptionKey: "No folder picked"])
    }
    let opened = url.startAccessingSecurityScopedResource()
    defer { if opened { url.stopAccessingSecurityScopedResource() } }
    if stale {
      let fresh = try url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
      UserDefaults.standard.set(fresh, forKey: Self.bookmarkKey)
    }
    return try body(url)
  }

  /// Do file work on the queue with the folder open, and report it.
  private func run<T>(_ completion: @escaping (T?, Error?) -> Void, _ body: @escaping (URL) throws -> T?) {
    queue.async {
      do { completion(try self.withFolder(body), nil) } catch { completion(nil, error) }
    }
  }

  private func coordinatedRead<T>(_ target: URL, _ body: (URL) throws -> T) throws -> T {
    var result: Result<T, Error>?
    var coordination: NSError?
    NSFileCoordinator().coordinate(readingItemAt: target, options: [], error: &coordination) { url in
      result = Result { try body(url) }
    }
    if let coordination { throw coordination }
    return try result!.get()
  }

  private func coordinatedWrite(_ target: URL, options: NSFileCoordinator.WritingOptions = [], _ body: (URL) throws -> Void) throws {
    var result: Result<Void, Error>?
    var coordination: NSError?
    NSFileCoordinator().coordinate(writingItemAt: target, options: options, error: &coordination) { url in
      result = Result { try body(url) }
    }
    if let coordination { throw coordination }
    try result!.get()
  }
}

private final class PickDelegate: NSObject, UIDocumentPickerDelegate {
  private let done: (URL?) -> Void
  init(done: @escaping (URL?) -> Void) { self.done = done }
  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) { done(urls.first) }
  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { done(nil) }
}
