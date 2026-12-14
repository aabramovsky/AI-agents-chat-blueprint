// null / absent means live inheritance, a nonempty list replaces the project roots.
export const agentFolders = (project, agent) => agent.paths ?? project.paths;

/** What is wrong with a personal folder list, as the catalog key of the message; null when nothing is. */
export function folderListProblem(paths) {
  return !Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !p.trim())
    ? 'errors.agent.folderListEmpty' : null;
}
