/**
 * @file src/toolPathUtils.js
 * @description Pure leaf helper (fan-out = 0) for extracting file paths from agent tool params.
 * Extracted so peer bridge modules (acpBridge, streamJsonBridge) stay strictly orthogonal.
 */
export function extractToolFilePath(params) {
  if (!params || typeof params !== 'object') return '';
  const candidate =
    params.path ??
    params.file_path ??
    params.filePath ??
    params.TargetFile ??
    params.target_file ??
    params.filename ??
    '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}
