/** Non-repeating bytes, so a dropped or reordered chunk changes the digest. */
export function patternBytes(length: number): Buffer {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) bytes[index] = (index * 131) % 251;
  return bytes;
}
