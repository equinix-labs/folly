import { randomUUID } from 'node:crypto';

/** The bearer tokens that the token operations issued. */
export class TokenStore {
  private readonly tokens = new Set<string>();
  mint(): string {
    return `folly-token-${randomUUID()}`;
  }
  add(token: string): void {
    this.tokens.add(token);
  }
  has(token: string): boolean {
    return this.tokens.has(token);
  }
}
