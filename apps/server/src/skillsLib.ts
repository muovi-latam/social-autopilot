import { resolve } from 'node:path';
import { REPO_ROOT } from './config.js';

/**
 * The skill pack's shared files the server reads (skills/_lib): the same files the skills'
 * Python scripts read, so a brand edits one file and both follow. The server image (Dockerfile,
 * `server` stage) copies exactly these to the same place under /app; a test holds the two
 * lists together.
 */
export const SKILLS_LIB_DIR = resolve(REPO_ROOT, 'skills', '_lib');

export const SERVER_SKILL_FILES = ['platforms.json', 'slop.json', 'hooks.json'] as const;
export type ServerSkillFile = (typeof SERVER_SKILL_FILES)[number];

export const skillFile = (name: ServerSkillFile) => resolve(SKILLS_LIB_DIR, name);
