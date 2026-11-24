import {
  isDangerousExtension,
  isDangerousMime,
  safeDownloadType,
  safeExtension,
} from './document-keys';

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

describe('isDangerousMime (executable-content refusal)', () => {
  it.each(['text/html', 'application/xhtml+xml', 'image/svg+xml'])('%s is dangerous', (m) => {
    expect(isDangerousMime(m)).toBe(true);
  });

  it.each([
    'application/pdf',
    'image/png',
    'text/plain',
    'text/csv',
    'application/json',
    // PO-147-F3: XML and code types are allowed (downloads are forced attachments).
    'text/xml',
    'application/xml',
    'text/javascript',
    'application/javascript',
    'application/x-javascript',
    'application/ecmascript',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ])('%s is not dangerous', (m) => {
    expect(isDangerousMime(m)).toBe(false);
  });

  it('ignores parameters and case', () => {
    expect(isDangerousMime('text/HTML; charset=UTF-8')).toBe(true);
    expect(isDangerousMime('IMAGE/SVG+XML')).toBe(true);
    expect(isDangerousMime('text/plain; charset=utf-8')).toBe(false);
  });

  it('handles null/undefined/empty', () => {
    expect(isDangerousMime(null)).toBe(false);
    expect(isDangerousMime(undefined)).toBe(false);
    expect(isDangerousMime('')).toBe(false);
  });
});

describe('isDangerousExtension (executable-content refusal by file name)', () => {
  // PO-147-F3: the whole denylist, exactly.
  it.each(['html', 'htm', 'svg', 'xhtml', 'shtml'])('%s is dangerous', (ext) => {
    expect(isDangerousExtension(ext)).toBe(true);
  });

  it.each(['pdf', 'png', 'jpg', 'txt', 'csv', 'xlsx', 'docx', 'bin', 'gz'])(
    '%s is not dangerous',
    (ext) => {
      expect(isDangerousExtension(ext)).toBe(false);
    },
  );

  // PO-147-F3: code files and XML are allowed.
  it.each([
    'xml',
    'js',
    'mjs',
    'cjs',
    'jsx',
    'ts',
    'tsx',
    'vue',
    'py',
    'go',
    'rs',
    'java',
    'rb',
    'php',
    'sh',
    'sql',
    'css',
    'json',
    'yaml',
    'md',
  ])('%s (code or XML) is allowed', (ext) => {
    expect(isDangerousExtension(ext)).toBe(false);
  });

  it('is case-insensitive and exact', () => {
    expect(isDangerousExtension('HTML')).toBe(true);
    expect(isDangerousExtension('SV')).toBe(false);
    expect(isDangerousExtension('xmls')).toBe(false);
  });
});

describe('safeDownloadType (presigned GET Content-Type)', () => {
  it.each([
    ['brief.pdf', 'application/pdf'],
    ['cat.png', 'image/png'],
    ['photo.jpeg', 'image/jpeg'],
    ['anim.gif', 'image/gif'],
    ['pic.webp', 'image/webp'],
    ['notes.txt', 'text/plain; charset=utf-8'],
  ])('%s -> %s', (name, type) => {
    expect(safeDownloadType(name)).toBe(type);
  });

  it.each(['page.html', 'logo.svg', 'data.xml', 'sheet.xlsx', 'noext'])(
    '%s -> application/octet-stream (never renderable)',
    (name) => {
      expect(safeDownloadType(name)).toBe('application/octet-stream');
    },
  );
});
