/**
 * semantic-release config. `commitlint.config.js` derives the PR-title type
 * list from it, so custom commit types are declared once, here.
 */
export default {
  branches: ["main"],
  plugins: [
    // conventionalcommits, not the plugins' default angular preset: angular's
    // header pattern rejects `feat(scope)!:`, so a `!` breaking change would not
    // release at all.
    ["@semantic-release/commit-analyzer", { preset: "conventionalcommits" }],
    [
      "@semantic-release/release-notes-generator",
      {
        preset: "conventionalcommits",
        parserOpts: { referenceActions: [] },
        writerOpts: { finalizeContext: withoutReferences },
      },
    ],
    // No comment or label on each released PR. The plugin sends them 3 s apart,
    // after the tag exists and before the images are published, so a release of
    // many PRs can run into the release job's time limit and end without images.
    ["@semantic-release/github", { successCommentCondition: false }],
  ],
};

/**
 * The notes' context without each commit's references, which the preset would
 * append as `, references #1 #2`: every issue a squashed body mentions.
 * The PR number in the subject stays linked.
 */
function withoutReferences(context) {
  return {
    ...context,
    commitGroups: context.commitGroups.map((group) => ({
      ...group,
      commits: group.commits.map((commit) => ({ ...commit, references: [] })),
    })),
  };
}
