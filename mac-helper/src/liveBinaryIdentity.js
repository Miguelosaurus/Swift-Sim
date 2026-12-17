const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTITY_FIELDS = ["bundle_id", "bundle_version", "build_number", "executable_uuid", "debug_dylib_uuid"];
const MAX_MACHO_HEADER_BYTES = 16 * 1024 * 1024;

// Read LC_UUID, never a path/name heuristic. Universal binaries must contain one
// unambiguous arm64 image; symbols from another slice cannot grant compatibility.
export function machoUUID(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 32) throw identityError();
  return machoUUIDFromReader(bytes.length, (position, length) => bytes.subarray(position, position + length));
}

export function machoUUIDFromReader(fileSize, readRange) {
  if (!Number.isSafeInteger(fileSize) || fileSize < 32 || typeof readRange !== "function") throw identityError();
  const readExact = (position, length) => {
    if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 || position + length > fileSize) throw identityError();
    const slice = readRange(position, length);
    if (!Buffer.isBuffer(slice) || slice.length !== length) throw identityError();
    return slice;
  };
  const head = readExact(0, 32);
  const fat = head.readUInt32BE(0);
  let sliceStart = 0; let sliceSize = fileSize; let thinHead = head;
  if (fat === 0xcafebabe || fat === 0xcafebabf) {
    const count = head.readUInt32BE(4); const width = fat === 0xcafebabe ? 20 : 32;
    const tableSize = 8 + count * width;
    if (count < 1 || count > 64 || fileSize < tableSize) throw identityError();
    const table = readExact(0, tableSize);
    const slices = [];
    for (let index = 0; index < count; index += 1) {
      const offset = 8 + index * width;
      if (table.readUInt32BE(offset) !== 0x0100000c) continue;
      const start = width === 20 ? table.readUInt32BE(offset + 8) : Number(table.readBigUInt64BE(offset + 8));
      const size = width === 20 ? table.readUInt32BE(offset + 12) : Number(table.readBigUInt64BE(offset + 16));
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(size) || start < tableSize || size < 32 || start + size > fileSize) throw identityError();
      slices.push({ start, size });
    }
    if (slices.length !== 1) throw identityError();
    sliceStart = slices[0].start; sliceSize = slices[0].size;
    thinHead = readExact(sliceStart, 32);
  }
  if (thinHead.readUInt32LE(0) !== 0xfeedfacf || thinHead.readUInt32LE(4) !== 0x0100000c) throw identityError();
  const count = thinHead.readUInt32LE(16); const length = thinHead.readUInt32LE(20);
  const total = 32 + length;
  if (count > 20_000 || total > sliceSize || total > MAX_MACHO_HEADER_BYTES) throw identityError();
  return parseThinMachoUUID(readExact(sliceStart, total));
}

function parseThinMachoUUID(image) {
  if (image.length < 32 || image.readUInt32LE(0) !== 0xfeedfacf || image.readUInt32LE(4) !== 0x0100000c) throw identityError();
  const count = image.readUInt32LE(16); const length = image.readUInt32LE(20);
  if (count > 20_000 || 32 + length > image.length) throw identityError();
  let cursor = 32; let uuid = "";
  for (let index = 0; index < count; index += 1) {
    if (cursor + 8 > 32 + length) throw identityError();
    const command = image.readUInt32LE(cursor); const size = image.readUInt32LE(cursor + 4);
    if (size < 8 || cursor + size > 32 + length) throw identityError();
    if (command === 0x1b) {
      if (size !== 24 || uuid) throw identityError();
      const hex = image.subarray(cursor + 8, cursor + 24).toString("hex");
      uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    cursor += size;
  }
  if (!UUID_PATTERN.test(uuid)) throw identityError();
  return uuid;
}

export function normalizedLiveBinaryIdentity(value) {
  if (!value || typeof value !== "object") throw identityError();
  const identity = {};
  for (const key of IDENTITY_FIELDS) {
    if (typeof value[key] !== "string" || !value[key] || value[key].length > 256) throw identityError();
    identity[key] = key.endsWith("_uuid") ? value[key].toLowerCase() : value[key];
    if (key.endsWith("_uuid") && !UUID_PATTERN.test(identity[key])) throw identityError();
  }
  return identity;
}

export function liveBinaryMatches(expected, actual) {
  try {
    const left = normalizedLiveBinaryIdentity(expected); const right = normalizedLiveBinaryIdentity(actual);
    return IDENTITY_FIELDS.every((key) => left[key] === right[key]);
  } catch { return false; }
}

function identityError() { return Object.assign(new Error("The Debug app's exact binary identity could not be established. Rebuild its live integration before queuing edits."), { code: "LIVE_BINARY_PROVENANCE_REQUIRED" }); }
