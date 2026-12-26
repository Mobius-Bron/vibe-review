import { isUtf8 } from 'node:buffer';
import { extname } from 'node:path';

// Large asset sets should be excluded before any file I/O, even if the file
// is an empty placeholder, a deleted asset, or a text-form Git LFS pointer.
const binaryExtensions = new Set([
  'uasset',
  'umap',
  'uexp',
  'ubulk',
  'uptnl',
  'ucas',
  'utoc',
  'pak',
  'locres',
  'ushaderbytecode',
  'png',
  'apng',
  'jpg',
  'jpeg',
  'jfif',
  'gif',
  'bmp',
  'ico',
  'icns',
  'webp',
  'avif',
  'heic',
  'heif',
  'tga',
  'tif',
  'tiff',
  'psd',
  'dds',
  'exr',
  'hdr',
  'ktx',
  'ktx2',
  'svgz',
  'wav',
  'ogg',
  'mp3',
  'flac',
  'mp4',
  'mov',
  'avi',
  'webm',
  'glb',
  'blend',
  'zip',
  'gz',
  '7z',
  'rar',
  'xz',
  'pdf',
  'vsix',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'exe',
  'dll',
  'pdb',
  'so',
  'dylib',
  'wasm',
  'pyc',
  'class',
  'jar',
]);

export function isBinaryPath(file: string) {
  return binaryExtensions.has(extname(file).slice(1).toLowerCase());
}

export const limit = 1024 * 1024;
export const tooLarge = '文件超过 1 MiB，请使用 VS Code 源代码管理查看。';
export class UnsupportedContent extends Error {}

export function decode(data: Buffer) {
  if (data.length > limit) throw new UnsupportedContent(tooLarge);
  if (data.includes(0) || !isUtf8(data))
    throw new UnsupportedContent('仅支持 UTF-8 文本，已跳过二进制文件或其他编码。');
  const value = data.toString('utf8');
  if (/^\uFEFF?version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n/.test(value))
    throw new UnsupportedContent('Git LFS 指针不参与文本审查。');
  if (
    /[\x01-\x08\x0b\x0e-\x1f\x7f]/.test(value) ||
    /^(?:GIF8[79]a|%PDF-\d|RIFF....(?:WEBP|WAVE))/.test(value)
  )
    throw new UnsupportedContent('二进制内容不参与文本审查。');
  if (/\r(?!\n)/.test(value)) throw new UnsupportedContent('不支持单独使用 CR 换行的文件。');
  return value;
}

export function supportsBytes(data: Buffer) {
  try {
    decode(data);
    return true;
  } catch (error) {
    if (error instanceof UnsupportedContent) return false;
    throw error;
  }
}
