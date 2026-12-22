/** The Claude runner's extra tools: unioned onto the default list when a step does not set
 *  allowedTools. Data only: importing it loads no adapter. */
export const CLAUDE_EXTRA_TOOLS: readonly string[] = ['Artifact', 'ArtifactData'];
