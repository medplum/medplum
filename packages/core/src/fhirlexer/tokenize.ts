// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
export interface Marker {
  index: number;
  line: number;
  column: number;
}

export interface Token {
  id: string;
  value: string;
  /** Offset of the token in the input. Line and column are computed on demand by {@link getMarker}. */
  index: number;
}

const STANDARD_UNITS = [
  'year',
  'years',
  'month',
  'months',
  'week',
  'weeks',
  'day',
  'days',
  'hour',
  'hours',
  'minute',
  'minutes',
  'second',
  'seconds',
  'millisecond',
  'milliseconds',
];

/**
 * Matches an unquoted date or dateTime literal: a 4 digit year, a 2 digit month, and then only
 * characters that can appear in a day or time part, up to the end of the token.
 *
 * Used to tell a date literal apart from other values that also start with digits followed by "-",
 * such as a UUID: "2014-10-10" is a date, "12345678-1234-4123-8123-123456789abc" is not.
 */
const DATE_TIME_LITERAL_REGEX = /\d{4}-\d{2}[\dT:.+\-Z]*(?=[\s)\]]|$)/y;

const ESCAPE_MAP: Record<string, string> = {
  "'": "'",
  '"': '"',
  '`': '`',
  r: '\r',
  n: '\n',
  t: '\t',
  f: '\f',
  '\\': '\\',
};

// Character classes for ASCII codes, so scan loops test a bitmask instead of calling a predicate per character
const DIGIT = 1;
const SYMBOL = 2; // Default symbol characters: `[$\w%]`
const DATE = 4;
const TIME = 8;
const CHAR_CLASS = new Uint8Array(128);
for (let c = 0; c < 128; c++) {
  let flags = 0;
  if (isDigit(c)) {
    flags |= DIGIT | DATE | TIME;
  }
  if (isWordChar(c) || c === 36 || c === 37) {
    flags |= SYMBOL;
  }
  if (c === 45) {
    flags |= DATE; // -
  }
  if (c === 58) {
    flags |= TIME; // :
  }
  CHAR_CLASS[c] = flags;
}

const EMPTY_OPERATORS: string[] = [];
/** Operators by the char code of their first character, cached per operator list. */
const OPERATOR_INDEXES = new WeakMap<string[], (string[] | undefined)[]>();

function getOperatorIndex(operators: string[]): (string[] | undefined)[] {
  let index = OPERATOR_INDEXES.get(operators);
  if (!index) {
    index = [];
    for (const op of operators) {
      (index[op.charCodeAt(0)] ??= []).push(op);
    }
    OPERATOR_INDEXES.set(operators, index);
  }
  return index;
}

export interface TokenizerOptions {
  dateTimeLiterals?: boolean;
  symbolRegex?: RegExp;
}

export class Tokenizer {
  private readonly str: string;
  private readonly keywords: string[];
  private readonly operatorIndex: (string[] | undefined)[];
  private readonly dateTimeLiterals: boolean;
  private readonly symbolRegex: RegExp | undefined;
  private readonly result: Token[] = [];
  private index = 0;

  constructor(str: string, keywords: string[], operators: string[], options?: TokenizerOptions) {
    this.str = str;
    this.keywords = keywords;
    this.operatorIndex = getOperatorIndex(operators);
    this.dateTimeLiterals = !!options?.dateTimeLiterals;
    this.symbolRegex = options?.symbolRegex;
  }

  tokenize(): Token[] {
    while (this.index < this.str.length) {
      const token = this.consumeToken();
      if (token) {
        this.result.push(token);
      }
    }
    return this.result;
  }

  /**
   * Returns true if the next token is a quantity unit: a string, or a standard calendar duration unit.
   *
   * Only strings and symbols are examined, which never consume a number. Peeking with `consumeToken`
   * would recurse through `consumeNumber` for every number in a run like "1 1 1 1 ...".
   * @returns True if the next token is a unit.
   */
  private peekUnit(): boolean {
    const saved = this.index;
    this.consumeWhile(isWhitespace);
    const start = this.index;
    const c = this.curr();
    let token: Token | undefined;
    if (c === "'" || c === '"' || c === '`') {
      token = buildToken(c === '`' ? 'Symbol' : 'String', this.consumeString(c), start);
    } else if (c && isWordChar(c.codePointAt(0) ?? -1)) {
      token = this.consumeSymbol(start);
    }
    this.index = saved;
    return isUnitToken(token);
  }

  private consumeToken(): Token | undefined {
    const str = this.str;
    while (this.index < str.length && isWhitespace(str.charCodeAt(this.index))) {
      this.index++;
    }

    const c = this.str[this.index];
    if (!c) {
      return undefined;
    }

    const start = this.index;
    const next = this.peek();

    if (c === '/' && next === '*') {
      const end = str.indexOf('*/', start);
      this.index = end === -1 ? str.length : end + 2;
      return buildToken('Comment', str.substring(start, this.index), start);
    }

    if (c === '/' && next === '/') {
      const end = str.indexOf('\n', start);
      this.index = end === -1 ? str.length : end;
      return buildToken('Comment', str.substring(start, this.index), start);
    }

    if (c === "'" || c === '"' || c === '`') {
      return buildToken(c === '`' ? 'Symbol' : 'String', this.consumeString(c), start);
    }

    if (c === '@') {
      this.index++; // Consume "@"
      return this.consumeDateTime(start);
    }

    const code = str.charCodeAt(start);
    if (isDigit(code)) {
      return this.consumeNumber(start);
    }

    if (isWordChar(code)) {
      return this.consumeSymbol(start);
    }

    if (c === '$' || c === '%') {
      if (isWordChar(next.charCodeAt(0))) {
        return this.consumeSymbol(start);
      }
      if (next === "'" || next === '"' || next === '`') {
        this.index++; // Consume "$" or "%"
        this.consumeString(next);
        return buildToken('Symbol', str.substring(start, this.index), start);
      }
    }

    return this.consumeOperator(start);
  }

  /**
   * Consumes a quoted string, including the closing quote, and returns its unescaped contents.
   * @param endChar - The quote character that opened the string.
   * @returns The unescaped string contents.
   */
  private consumeString(endChar: string): string {
    const str = this.str;
    let value = '';
    let chunkStart = ++this.index; // Skip the opening quote
    while (this.index < str.length) {
      const c = str[this.index];
      if (c === endChar) {
        break;
      }
      if (c !== '\\') {
        this.index++;
        continue;
      }
      value += str.substring(chunkStart, this.index);
      const escape = str[++this.index];
      const escaped = ESCAPE_MAP[escape];
      if (escaped !== undefined) {
        value += escaped;
        this.index++;
      } else if (escape === 'u') {
        const hex = str.substring(++this.index, this.index + 4);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          value += String.fromCodePoint(Number.parseInt(hex, 16));
          this.index += 4;
        } else {
          value += 'u';
        }
      }
      // From the spec: https://build.fhir.org/ig/HL7/FHIRPath/#string
      // If a \ is used at the beginning of a non-escape sequence, it will be ignored and will not appear in the sequence.
      chunkStart = this.index;
    }
    value += str.substring(chunkStart, this.index);
    this.index++; // Skip the closing quote
    return value;
  }

  private consumeDateTime(tokenStart: number): Token {
    const start = this.index;
    this.consumeWhile(DATE);

    let foundTime = false;
    let foundTimeZone = false;

    if (this.curr() === 'T') {
      foundTime = true;
      this.index++;
      this.consumeWhile(TIME);

      if (this.curr() === '.' && isDigit(this.str.charCodeAt(this.index + 1))) {
        this.index++;
        this.consumeWhile(DIGIT);
      }

      if (this.curr() === 'Z') {
        foundTimeZone = true;
        this.index++;
      } else if (this.curr() === '+' || this.curr() === '-') {
        foundTimeZone = true;
        this.index++;
        this.consumeWhile(TIME);
      }
    }

    if (this.index === start) {
      throw new Error('Invalid DateTime literal');
    }

    let value = this.str.substring(start, this.index);
    if (value.endsWith('T')) {
      // The date/time string ended with a "T", which is valid FHIRPath, but not valid ISO8601.
      // Strip the "T" and treat as a date.
      value = value.substring(0, value.length - 1);
    } else if (!value.startsWith('T') && foundTime && !foundTimeZone) {
      // FHIRPath spec says timezone is optional: https://build.fhir.org/ig/HL7/FHIRPath/#datetime
      // The FHIRPath test suite expects the timezone to be "Z" if not specified.
      // See: https://github.com/HL7/FHIRPath/blob/master/tests/r4/tests-fhir-r4.xml
      value += 'Z';
    }
    return buildToken('DateTime', value, tokenStart);
  }

  private consumeNumber(start: number): Token {
    let id = 'Number';
    this.consumeWhile(DIGIT);

    if (this.curr() === '.' && isDigit(this.str.charCodeAt(this.index + 1))) {
      this.index++;
      this.consumeWhile(DIGIT);
    }

    const terminal = this.curr();
    if (terminal === '-' && this.dateTimeLiterals) {
      DATE_TIME_LITERAL_REGEX.lastIndex = start;
      if (DATE_TIME_LITERAL_REGEX.test(this.str)) {
        this.index = start;
        return this.consumeDateTime(start);
      }
      // Digits followed by "-" that are not a date, such as the UUID
      // "12345678-1234-4123-8123-123456789abc". Consuming those as a dateTime literal would end the
      // token at the first letter ("12345678-1234-4"), silently changing the value and leaving the
      // remainder to be parsed as separate tokens.
      return this.consumeUnquotedString(start);
    } else if (terminal === ' ') {
      if (this.peekUnit()) {
        id = 'Quantity';
        this.consumeToken();
      }
    } else if (isWordStartChar(this.str.charCodeAt(this.index))) {
      // This cannot be a number, fall back to parsing as string
      return this.consumeUnquotedString(start);
    }

    return buildToken(id, this.str.substring(start, this.index), start);
  }

  /**
   * Consumes an unquoted string value that begins with digits, such as a UUID in a `_filter`
   * expression, starting over from the beginning of the value.
   *
   * The value ends at the first character that cannot be part of a token, per `symbolRegex`. For the
   * `_filter` tokenizer that is whitespace, ")", and "]", so a value at the end of a nested
   * expression such as "(_id eq 12345678-1234-4123-8123-123456789abc)" does not swallow the closing
   * parenthesis.
   *
   * @param start - The index of the first character of the value.
   * @returns The string token.
   */
  private consumeUnquotedString(start: number): Token {
    this.index = start;
    this.consumeSymbolChars();
    return buildToken('String', this.str.substring(start, this.index), start);
  }

  private consumeSymbol(start: number): Token {
    this.consumeSymbolChars();
    const value = this.str.substring(start, this.index);
    if (this.result.at(-1)?.value !== '.' && this.keywords.includes(value)) {
      return buildToken(value, value, start);
    }
    return buildToken('Symbol', value, start);
  }

  private consumeSymbolChars(): void {
    const str = this.str;
    const regex = this.symbolRegex;
    if (regex) {
      while (this.index < str.length && regex.test(str[this.index])) {
        this.index++;
      }
    } else {
      this.consumeWhile(SYMBOL);
    }
  }

  private consumeOperator(start: number): Token {
    for (const op of this.operatorIndex[this.str.charCodeAt(start)] ?? EMPTY_OPERATORS) {
      if (this.str.startsWith(op, start)) {
        this.index += op.length;
        return buildToken(op, op, start);
      }
    }
    const c = this.str[this.index++];
    return buildToken(c, c, start);
  }

  private consumeWhile(mask: number): void {
    const str = this.str;
    let i = this.index;
    while (i < str.length) {
      const code = str.charCodeAt(i);
      if (code >= 128 || (CHAR_CLASS[code] & mask) === 0) {
        break;
      }
      i++;
    }
    this.index = i;
  }

  private curr(): string | undefined {
    return this.str[this.index];
  }

  private peek(): string {
    return this.str[this.index + 1] ?? '';
  }
}

function buildToken(id: string, value: string, index: number): Token {
  return { id, value, index };
}

/**
 * Returns the line (1-based) and column (0-based) of an offset in the input.
 * @param str - The input string.
 * @param index - The offset, such as a token's index.
 * @returns The marker for the offset.
 */
export function getMarker(str: string, index: number): Marker {
  let line = 1;
  let lineStart = 0;
  let newline = str.indexOf('\n');
  while (newline !== -1 && newline < index) {
    line++;
    lineStart = newline + 1;
    newline = str.indexOf('\n', lineStart);
  }
  return { index, line, column: index - lineStart };
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57; // 0-9
}

function isWordStartChar(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

// Same as the regex `\w`
function isWordChar(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

// Same as the regex `\s`
function isWhitespace(code: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return /\s/.test(String.fromCharCode(code));
}

function isUnitToken(token: Token | undefined): boolean {
  if (token) {
    if (token.id === 'String') {
      return true;
    }

    if (token.id === 'Symbol' && STANDARD_UNITS.includes(token.value)) {
      return true;
    }
  }

  return false;
}
