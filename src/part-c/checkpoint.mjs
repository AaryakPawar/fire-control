import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync,
  rmSync, writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';

/**
 * @api Checkpoint
 * Stores a versioned JSON checkpoint using atomic file replacement.
 * @property {string} path - File path for the checkpoint.
 */
export class Checkpoint {
  /**
   * @api Checkpoint.constructor
   * Configure the location of a checkpoint file.
   * @param {string} path - File path to read and write.
   * @returns {Checkpoint} Configured checkpoint instance.
   */
  constructor(path) {
    this.path = path;
  }

  /**
   * @api Checkpoint.read
   * Read and check the checkpoint version.
   * @returns {object|null} Saved data, or null when the file does not exist. Invalid checkpoint files raise an error.
   */
  read() {
    try {
      const { version, data } = JSON.parse(readFileSync(this.path, 'utf8'));
      if (version !== 1 || !data || typeof data !== 'object') throw new Error('Unsupported checkpoint format');
      return data;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error('Cannot read checkpoint ' + this.path, { cause: error });
    }
  }

  /**
   * @api Checkpoint.write
   * Flush versioned JSON and replace the prior checkpoint.
   * @param {object} data - Serializable state to persist.
   * @returns {void} Completes after replacement, or throws on a filesystem error.
   */
  write(data) {
    const parent = dirname(this.path);
    mkdirSync(parent, { recursive: true });
    const temporary = this.path + '.' + randomUUID() + '.tmp';
    try {
      const file = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(file, JSON.stringify({ version: 1, data }));
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, this.path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
