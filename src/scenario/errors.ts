/** A flow or a scenario configuration that Folly cannot use. The message names every problem. */
export class ScenarioError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(problems.length ? `${message}\n${problems.map((p) => `  - ${p}`).join('\n')}` : message);
    this.name = 'ScenarioError';
  }
}
