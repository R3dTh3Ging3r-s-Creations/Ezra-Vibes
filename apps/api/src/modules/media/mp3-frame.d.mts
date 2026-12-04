import type { FileHandle } from 'node:fs/promises';
export function hasCompleteMp3Frame(file: FileHandle, size: number): Promise<boolean>;
