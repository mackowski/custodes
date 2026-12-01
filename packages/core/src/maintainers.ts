/**
 * `author_association` values that make someone a maintainer (ADR 0013): write access or
 * organisation membership. One set for every agent: pr-gate's exemption, cheatsheet-review's
 * maintainer requests, the specialists' maintainer comments and the base of backlog-review's light
 * re-review must not drift apart.
 */
export const MAINTAINER_ASSOCIATIONS: ReadonlySet<string> = new Set([
  'OWNER',
  'MEMBER',
  'COLLABORATOR',
]);
