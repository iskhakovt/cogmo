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
        presetConfig: { formatIssueUrl: pullRequestUrl },
        parserOpts: { referenceActions: [] },
        writerOpts: { finalizeContext: (context) => withTidyNotes(withoutReferences(context)) },
      },
    ],
    // No comment or label on each released PR. The plugin sends them 3 s apart,
    // after the tag exists and before the images are published, so a release of
    // many PRs can run into the release job's time limit and end without images.
    ["@semantic-release/github", { successCommentCondition: false }],
  ],
};

/**
 * The link for a `#1` in a subject. It is the squash-merged PR's number, which
 * the preset would link as an issue.
 */
function pullRequestUrl(context, reference) {
  return `${context.host}/${context.owner}/${context.repository}/pull/${reference.issue}`;
}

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

/**
 * The notes' context with each breaking change as one entry: its `BREAKING
 * CHANGE:` text without the trailers a squashed body ends in or the line breaks
 * it was wrapped at, and the PR's link. A `!` alone has the subject as its text.
 */
function withTidyNotes(context) {
  const tidy = ({ text, commit }) => {
    const entry = text
      .replace(/\n+(?:🤖 |[A-Z][\w-]*-by: |Claude-Session: )[\s\S]*$/i, "")
      .replace(/(?<!\n)\n(?![\n*-])/g, " ")
      .trim();
    const link = /\(\[#\d+\]\([^)]*\)\)$/.exec(commit.subject ?? "")?.[0];
    return link && !entry.includes(link) ? `${entry} ${link}` : entry;
  };
  return {
    ...context,
    noteGroups: context.noteGroups.map((group) => ({
      ...group,
      notes: group.notes.map((note) => ({ ...note, text: tidy(note) })),
    })),
  };
}
