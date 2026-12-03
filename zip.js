(() => {
  const CHUNK_SIZE = 64 * 1024;
  const textEncoder = new TextEncoder();
  const crcTable = new Uint32Array(256);

  for (let index = 0; index < crcTable.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    crcTable[index] = value >>> 0;
  }

  function safePath(path, fallback) {
    const parts = String(path || fallback).replace(/\\/g, "/").split("/")
      .filter((part) => part && part !== ".")
      .map((part) => part === ".." ? "_" : part.replace(/[\u0000-\u001f]/g, "_"));
    return parts.join("/") || fallback;
  }

  function write16(view, offset, value) { view.setUint16(offset, value, true); }
  function write32(view, offset, value) { view.setUint32(offset, value, true); }
  function write64(view, offset, value) { view.setBigUint64(offset, BigInt(value), true); }

  function localHeader(entry) {
    const nameLength = entry.nameBytes.length;
    const header = new Uint8Array(30 + nameLength + 20);
    const view = new DataView(header.buffer);
    write32(view, 0, 0x04034b50);
    write16(view, 4, 45);
    write16(view, 6, 0x0800);
    write16(view, 8, 0);
    write16(view, 10, 0);
    write16(view, 12, 33);
    write32(view, 14, entry.crc32);
    write32(view, 18, 0xffffffff);
    write32(view, 22, 0xffffffff);
    write16(view, 26, nameLength);
    write16(view, 28, 20);
    header.set(entry.nameBytes, 30);
    const extraOffset = 30 + nameLength;
    write16(view, extraOffset, 0x0001);
    write16(view, extraOffset + 2, 16);
    write64(view, extraOffset + 4, entry.size);
    write64(view, extraOffset + 12, entry.size);
    return header;
  }

  function centralHeader(entry) {
    const nameLength = entry.nameBytes.length;
    const header = new Uint8Array(46 + nameLength + 28);
    const view = new DataView(header.buffer);
    write32(view, 0, 0x02014b50);
    write16(view, 4, 0x032d);
    write16(view, 6, 45);
    write16(view, 8, 0x0800);
    write16(view, 10, 0);
    write16(view, 12, 0);
    write16(view, 14, 33);
    write32(view, 16, entry.crc32);
    write32(view, 20, 0xffffffff);
    write32(view, 24, 0xffffffff);
    write16(view, 28, nameLength);
    write16(view, 30, 28);
    write16(view, 32, 0);
    write16(view, 34, 0);
    write16(view, 36, 0);
    write32(view, 38, 0);
    write32(view, 42, 0xffffffff);
    header.set(entry.nameBytes, 46);
    const extraOffset = 46 + nameLength;
    write16(view, extraOffset, 0x0001);
    write16(view, extraOffset + 2, 24);
    write64(view, extraOffset + 4, entry.size);
    write64(view, extraOffset + 12, entry.size);
    write64(view, extraOffset + 20, entry.offset);
    return header;
  }

  async function fileCrc32(file, onBytes) {
    let crc = 0xffffffff;
    for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
      const bytes = new Uint8Array(await file.slice(offset, Math.min(offset + CHUNK_SIZE, file.size)).arrayBuffer());
      for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
      onBytes(bytes.byteLength);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  async function buildPlan(selection, onProgress = () => {}) {
    if (!Array.isArray(selection) || selection.length === 0) throw new Error("Choose at least one file or a folder containing files.");
    const entries = selection.map(({ file, path }) => {
      if (!(file instanceof Blob)) throw new Error("A selected item could not be read as a file.");
      const name = safePath(path, file.name || "file");
      const nameBytes = textEncoder.encode(name);
      if (nameBytes.length > 65535) throw new Error(`The path is too long to include in a ZIP: ${name}`);
      return { file, name, nameBytes, size: BigInt(file.size), modified: file.lastModified || 0 };
    }).sort((left, right) => {
      const byName = left.name.localeCompare(right.name);
      if (byName) return byName;
      if (left.size !== right.size) return left.size < right.size ? -1 : 1;
      return left.modified - right.modified;
    });

    const totalSourceBig = entries.reduce((sum, entry) => sum + entry.size, 0n);
    const projectedLocalSize = entries.reduce((sum, entry) => sum + BigInt(50 + entry.nameBytes.length) + entry.size, 0n);
    const projectedCentralSize = entries.reduce((sum, entry) => sum + BigInt(74 + entry.nameBytes.length), 0n);
    const projectedSize = projectedLocalSize + projectedCentralSize + 98n;
    if (projectedSize > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("This selection is larger than this browser can safely describe as one archive.");
    const totalSourceBytes = Number(totalSourceBig);
    let inspectedBytes = 0;
    let offset = 0n;
    for (const [index, entry] of entries.entries()) {
      entry.crc32 = await fileCrc32(entry.file, (byteCount) => {
        inspectedBytes += byteCount;
        onProgress(inspectedBytes, totalSourceBytes, index, entries.length);
      });
      entry.offset = offset;
      entry.local = localHeader(entry);
      offset += BigInt(entry.local.byteLength) + entry.size;
    }

    const centralOffset = offset;
    let centralSize = 0n;
    for (const entry of entries) {
      entry.central = centralHeader(entry);
      centralSize += BigInt(entry.central.byteLength);
    }
    const endRecordsSize = 56n + 20n + 22n;
    const archiveSize = centralOffset + centralSize + endRecordsSize;

    let archiveName = "zaptransfer-files.zip";
    if (entries.length === 1) archiveName = `${entries[0].name.split("/").at(-1)}.zip`;
    else {
      const roots = entries.map((entry) => entry.name.split("/")[0]);
      if (entries.every((entry) => entry.name.includes("/")) && roots.every((root) => root === roots[0])) archiveName = `${roots[0]}.zip`;
    }

    return {
      entries,
      name: archiveName,
      itemCount: entries.length,
      sourceBytes: totalSourceBytes,
      size: Number(archiveSize),
      centralOffset,
      centralSize,
    };
  }

  function* endRecords(plan) {
    const zip64 = new Uint8Array(56);
    const zip64View = new DataView(zip64.buffer);
    write32(zip64View, 0, 0x06064b50);
    write64(zip64View, 4, 44);
    write16(zip64View, 12, 45);
    write16(zip64View, 14, 45);
    write32(zip64View, 16, 0);
    write32(zip64View, 20, 0);
    write64(zip64View, 24, plan.itemCount);
    write64(zip64View, 32, plan.itemCount);
    write64(zip64View, 40, plan.centralSize);
    write64(zip64View, 48, plan.centralOffset);
    yield zip64;

    const locator = new Uint8Array(20);
    const locatorView = new DataView(locator.buffer);
    write32(locatorView, 0, 0x07064b50);
    write32(locatorView, 4, 0);
    write64(locatorView, 8, plan.centralOffset + plan.centralSize);
    write32(locatorView, 16, 1);
    yield locator;

    const end = new Uint8Array(22);
    const endView = new DataView(end.buffer);
    write32(endView, 0, 0x06054b50);
    write16(endView, 4, 0);
    write16(endView, 6, 0);
    write16(endView, 8, 0xffff);
    write16(endView, 10, 0xffff);
    write32(endView, 12, 0xffffffff);
    write32(endView, 16, 0xffffffff);
    write16(endView, 20, 0);
    yield end;
  }

  async function* segments(plan) {
    for (const entry of plan.entries) {
      yield entry.local;
      for (let offset = 0; offset < entry.file.size; offset += CHUNK_SIZE) {
        yield new Uint8Array(await entry.file.slice(offset, Math.min(offset + CHUNK_SIZE, entry.file.size)).arrayBuffer());
      }
    }
    for (const entry of plan.entries) yield entry.central;
    yield* endRecords(plan);
  }

  async function* streamChunks(plan, startOffset = 0) {
    let position = 0;
    let buffer = new Uint8Array(CHUNK_SIZE);
    let used = 0;
    for await (const segment of segments(plan)) {
      let segmentOffset = 0;
      if (position + segment.byteLength <= startOffset) {
        position += segment.byteLength;
        continue;
      }
      if (position < startOffset) segmentOffset = startOffset - position;
      position += segment.byteLength;
      while (segmentOffset < segment.byteLength) {
        const count = Math.min(buffer.byteLength - used, segment.byteLength - segmentOffset);
        buffer.set(segment.subarray(segmentOffset, segmentOffset + count), used);
        used += count;
        segmentOffset += count;
        if (used === buffer.byteLength) {
          yield buffer.buffer;
          buffer = new Uint8Array(CHUNK_SIZE);
          used = 0;
        }
      }
    }
    if (used) yield buffer.slice(0, used).buffer;
  }

  window.ZipArchive = { buildPlan, streamChunks };
})();
