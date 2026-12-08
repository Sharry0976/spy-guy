/**
 * Backend persistent store for community custom word pairs saved from rooms.
 * Keeps words server-side so future rooms can play with them without spoilers.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { validateWordPair } from './src/engine/wordBank.js';

function pairSignature(wordA, wordB) {
  const a = String(wordA ?? '').trim().toLowerCase();
  const b = String(wordB ?? '').trim().toLowerCase();
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

export function createCommunityWordStore({ filePath = null } = {}) {
  /** @type {Array<{ id: string, category: string, wordA: string, wordB: string, savedAt: number }>} */
  let pairs = [];
  const signatures = new Set();
  let nextSeq = 1;
  let writeQueue = Promise.resolve();

  function indexExisting(items) {
    pairs = [];
    signatures.clear();
    nextSeq = 1;
    for (const item of items) {
      const check = validateWordPair(item?.wordA, item?.wordB);
      if (!check.ok) continue;
      const sig = pairSignature(check.wordA, check.wordB);
      if (signatures.has(sig)) continue;
      signatures.add(sig);
      const id = `community-${nextSeq++}`;
      pairs.push({
        id,
        category: 'Community',
        wordA: check.wordA,
        wordB: check.wordB,
        savedAt: Number(item?.savedAt) || Date.now(),
      });
    }
  }

  function scheduleWrite() {
    if (!filePath) return Promise.resolve();
    const snapshot = JSON.stringify(pairs, null, 2);
    writeQueue = writeQueue
      .then(async () => {
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, snapshot, 'utf8');
      })
      .catch(() => {
        // Keep in-memory store functional even if disk is read-only
      });
    return writeQueue;
  }

  return {
    async load() {
      if (!filePath) return pairs;
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          indexExisting(parsed);
        }
      } catch {
        // No saved file yet or unreadable; start empty
      }
      return this.getPairs();
    },

    getPairs() {
      return pairs.map((p) => ({ ...p }));
    },

    getCount() {
      return pairs.length;
    },

    addPairs(rawPairs = []) {
      let addedCount = 0;
      const now = Date.now();
      for (const raw of rawPairs) {
        const check = validateWordPair(raw?.wordA, raw?.wordB);
        if (!check.ok) continue;
        const sig = pairSignature(check.wordA, check.wordB);
        if (signatures.has(sig)) continue;
        signatures.add(sig);
        pairs.push({
          id: `community-${nextSeq++}`,
          category: 'Community',
          wordA: check.wordA,
          wordB: check.wordB,
          savedAt: now,
        });
        addedCount += 1;
      }

      if (addedCount > 0) {
        scheduleWrite();
      }

      return { addedCount, totalCount: pairs.length };
    },

    flush() {
      return writeQueue;
    },
  };
}
