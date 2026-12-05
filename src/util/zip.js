import yauzl from 'yauzl';

/** Opens a zip archive; returns helpers to list entries and stream one entry. */
export function openZip(file) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => {
      if (err) return reject(err);
      const entries = new Map();
      zip.on('entry', (entry) => { entries.set(entry.fileName, entry); zip.readEntry(); });
      zip.on('end', () => resolve({
        names: () => [...entries.keys()],
        has: (name) => entries.has(name),
        stream: (name) => new Promise((res, rej) => {
          const entry = entries.get(name);
          if (!entry) return rej(new Error(`Zip entry not found: ${name}`));
          zip.openReadStream(entry, (e, s) => (e ? rej(e) : res(s)));
        }),
        close: () => zip.close(),
      }));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}
