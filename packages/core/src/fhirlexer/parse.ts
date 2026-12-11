// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0
import type { TypedValue } from '../types';
import type { Marker, Token } from './tokenize';
import { getMarker } from './tokenize';

export interface AtomContext {
  parent?: AtomContext;
  variables: Record<string, TypedValue>;
}
export interface Atom {
  eval(context: AtomContext, input: TypedValue[]): TypedValue[];

  toString(): string;
}

export abstract class PrefixOperatorAtom implements Atom {
  readonly operator: string;
  readonly child: Atom;

  constructor(operator: string, child: Atom) {
    this.operator = operator;
    this.child = child;
  }

  abstract eval(context: AtomContext, input: TypedValue[]): TypedValue[];

  toString(): string {
    return `${this.operator}(${this.child.toString()})`;
  }
}

export abstract class InfixOperatorAtom implements Atom {
  readonly operator: string;
  readonly left: Atom;
  readonly right: Atom;

  constructor(operator: string, left: Atom, right: Atom) {
    this.operator = operator;
    this.left = left;
    this.right = right;
  }

  abstract eval(context: AtomContext, input: TypedValue[]): TypedValue[];

  toString(): string {
    return `(${this.left.toString()} ${this.operator} ${this.right.toString()})`;
  }
}

export interface PrefixParselet {
  parse(parser: Parser, token: Token): Atom;
}

export interface InfixParselet {
  precedence: number;
  parse?(parser: Parser, left: Atom, token: Token): Atom;
}

export class ParserBuilder {
  private readonly prefixParselets: Record<string, PrefixParselet> = {};
  private readonly infixParselets: Record<string, InfixParselet> = {};

  public registerInfix(tokenType: string, parselet: InfixParselet): this {
    this.infixParselets[tokenType] = parselet;
    return this;
  }

  public registerPrefix(tokenType: string, parselet: PrefixParselet): this {
    this.prefixParselets[tokenType] = parselet;
    return this;
  }

  public prefix(tokenType: string, precedence: number, builder: (token: Token, right: Atom) => Atom): this {
    return this.registerPrefix(tokenType, {
      parse(parser, token) {
        const right = parser.consumeAndParse(precedence);
        return builder(token, right);
      },
    });
  }

  public infixLeft(
    tokenType: string,
    precedence: number,
    builder: (left: Atom, token: Token, right: Atom) => Atom
  ): this {
    return this.registerInfix(tokenType, {
      parse(parser, left, token) {
        const right = parser.consumeAndParse(precedence);
        return builder(left, token, right);
      },
      precedence,
    });
  }

  /**
   * Constructs a parser for the tokens.
   * @param input - The tokens.
   * @param source - The tokenized string, used to report the line and column of parse errors.
   * @returns The parser.
   */
  public construct(input: Token[], source?: string): Parser {
    return new Parser(input, this.prefixParselets, this.infixParselets, source);
  }
}

export class Parser {
  private tokens: Token[];
  private index = 0;
  private readonly prefixParselets: Record<string, PrefixParselet>;
  private readonly infixParselets: Record<string, InfixParselet>;
  private readonly source: string | undefined;

  constructor(
    tokens: Token[],
    prefixParselets: Record<string, PrefixParselet>,
    infixParselets: Record<string, InfixParselet>,
    source?: string
  ) {
    this.tokens = tokens;
    this.prefixParselets = prefixParselets;
    this.infixParselets = infixParselets;
    this.source = source;
  }

  hasMore(): boolean {
    return this.index < this.tokens.length;
  }

  match(expected: string): boolean {
    const token = this.peek();
    if (token?.id !== expected) {
      return false;
    }

    this.consume();
    return true;
  }

  consumeAndParse(precedence = Infinity): Atom {
    const token = this.consume();
    const prefix = this.prefixParselets[token.id];
    if (!prefix) {
      const { line, column } = this.getMarker(token);
      throw new Error(`Parse error at "${token.value}" (line ${line}, column ${column}). No matching prefix parselet.`);
    }

    let left = prefix.parse(this, token);

    while (this.index < this.tokens.length) {
      const next = this.tokens[this.index];
      const infix = this.getInfixParselet(next);
      if (!infix || precedence <= infix.precedence) {
        break;
      }
      this.index++;
      left = (infix.parse as (parser: Parser, left: Atom, token: Token) => Atom)(this, left, next);
    }

    return left;
  }

  getPrecedence(): number {
    const nextToken = this.peek();
    if (!nextToken) {
      return Infinity;
    }
    const parser = this.getInfixParselet(nextToken);
    if (parser) {
      return parser.precedence;
    }
    return Infinity;
  }

  consume(expectedId?: string, expectedValue?: string): Token {
    if (this.index >= this.tokens.length) {
      throw new Error('Cant consume unknown more tokens.');
    }
    if (expectedId && this.peek()?.id !== expectedId) {
      const actual = this.peek() as Token;
      const { line, column } = this.getMarker(actual);
      throw new Error(
        `Expected ${expectedId} but got "${actual.id}" (${actual.value}) at line ${line} column ${column}.`
      );
    }
    if (expectedValue && this.peek()?.value !== expectedValue) {
      const actual = this.peek() as Token;
      const { line, column } = this.getMarker(actual);
      throw new Error(`Expected "${expectedValue}" but got "${actual.value}" at line ${line} column ${column}.`);
    }
    return this.tokens[this.index++];
  }

  peek(): Token | undefined {
    return this.tokens[this.index];
  }

  removeComments(): void {
    const start = this.index;
    this.tokens = this.tokens.filter((t, i) => i >= start && t.id !== 'Comment');
    this.index = 0;
  }

  private getMarker(token: Token): Marker {
    return getMarker(this.source ?? '', token.index);
  }

  getInfixParselet(token: Token): InfixParselet | undefined {
    return this.infixParselets[token.id === 'Symbol' ? token.value : token.id];
  }
}
