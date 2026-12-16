import { BadRequestError } from './errors.js';

const BLANK = /^\p{White_Space}*$/u;

/** Blank: empty or only Unicode White_Space code points (not U+001C-001F, U+200B, U+FEFF). */
export const isBlank = (value: string): boolean => BLANK.test(value);

export function badRequest(message: string): BadRequestError {
  return new BadRequestError(message, { httpStatus: 400 });
}

/** Path ids are rejected when not a string, "", "." or ".." (path safety). */
export function checkPathId(id: unknown): void {
  if (typeof id !== 'string' || id === '' || id === '.' || id === '..') {
    throw badRequest('Invalid id: must be a non-empty identifier');
  }
}

/** CR or LF would inject into a multipart field value. */
export function checkFieldValue(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== 'string' || /[\r\n]/.test(value)) {
    throw badRequest('Invalid contact_list_id: must not contain line breaks');
  }
}
