// null / absent means live inheritance, a nonempty list replaces the project roots.
export const agentFolders = (project, agent) => agent.paths ?? project.paths;

export function folderListProblem(paths) {
  return !Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !p.trim())
    ? 'Укажите хотя бы одну папку; пути не должны быть пустыми.' : null;
}
