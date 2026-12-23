# Examples

Each example is a small, complete use of the package, run by this package's tests so it cannot drift from the API. Planned:

- **A derived task:** every machine sees the same arrival and computes the same notice; one sends it. The notifier's case.
- **A recorded task:** a device records work before it sleeps; a cadron does it.
- **A pinned task:** work only the machine holding a key can do, which waits for that machine.
- **A failed attempt:** the first machine dies partway through; the next one finishes.
