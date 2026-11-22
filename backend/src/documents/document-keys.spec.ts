import { safeExtension } from './document-keys';

describe('safeExtension (object-key extension allowlist)', () => {
  it.each([
    ['report.pdf', 'pdf'],
    ['Photo.JPEG', 'jpeg'],
    ['archive.tar.gz', 'gz'],
    ['noext', 'bin'],
    ['', 'bin'],
    ['trailing.', 'bin'],
    ['evil.pdf/../../x', 'bin'],
    ['a.ph p', 'bin'],
    ['a.verylongextension', 'bin'],
    ['a.html%2f..', 'bin'],
  ])('%s -> %s', (name, ext) => {
    expect(safeExtension(name)).toBe(ext);
  });
});
