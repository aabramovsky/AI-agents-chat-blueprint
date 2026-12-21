import { isDeepStrictEqual } from 'node:util';
import { sameOpenCodePath } from './opencode-profile.mjs';

const rule = (action,effect,resource='*') => ({action,resource,effect});
export const OPEN_CODE_AGENT = 'build';
const gated = ['edit','shell','external_directory'].map(action=>rule(action,'ask'));
const defaults = [rule('*','deny'),rule('read','ask'),rule('glob','ask'),rule('grep','ask'),...gated,rule('question','allow')];
const defaultAgentRules = [
  rule('*','allow'),rule('read','ask','*.env'),rule('read','ask','*.env.*'),rule('read','allow','*.env.example'),
];
const policies = ['plugin.use','mcp.use','skill.use','websearch.use','experimental.permission.save','experimental.server.pair']
  .map(action=>rule(action,'deny'));

export const openCodeConfiguration = {
  update:'disable', share:'disabled', default_agent:OPEN_CODE_AGENT, automations:false,
  snapshots:false, formatter:false, lsp:false, websearch:false,
  permissions:defaults, policies,
  experimental:{full_codemode:false,codemode_vm:false,codemode_agents:false,project_overlay:false,home_memory:false,
    browser_stream_tunnel:false,machine_relays:false,identities:false},
};

export function openCodeLocation(endpoint,cwd) {
  return endpoint+'?'+new URLSearchParams({'location[directory]':cwd});
}

export function openCodePermissions(location) {
  // When the location is a subdirectory of a larger worktree, OpenCode's
  // external-directory check treats the rest of that worktree as internal.
  // Require consent for reads/searches in that case as well.
  if (!sameOpenCodePath(location.directory,location.project.directory)) return defaults;
  return [...defaults,
    rule('read','allow'),rule('glob','allow'),rule('grep','allow'),
    rule('read','ask','..'),rule('read','ask','../*'),rule('read','ask','/*'),rule('read','ask','?:/*'),
    rule('read','ask','*.env'),rule('read','ask','*.env.*'),
  ];
}

export async function verifyOpenCodeConfiguration(server,cwd,signal) {
  const {profile,api} = server;
  const documents = await api('GET',openCodeLocation('/api/config',cwd),{signal});
  if (!Array.isArray(documents)) throw new Error('OpenCode did not report configuration sources');
  const controlled = documents.filter(entry=>entry.type==='document');
  if (controlled.length!==1 || !sameOpenCodePath(controlled[0].path,profile.configFile)
    || !isDeepStrictEqual(controlled[0].info,profile.configuration)
    || documents.some(entry=>entry.type!=='document'&&(entry.type!=='directory'||!sameOpenCodePath(entry.path,profile.configDir))))
    throw new Error('OpenCode loaded unexpected configuration sources');
}

export async function verifyOpenCodeAuthority(server,location,signal) {
  await verifyOpenCodeConfiguration(server,location.directory,signal);
  const actual = await server.api('GET',openCodeLocation('/api/agent/'+OPEN_CODE_AGENT,location.directory),{signal});
  const agent = actual?.data;
  // Before a location activates the view may contain only the shipped rules.
  // After activation it includes the verified global rules and browser denials.
  const shipped = [...defaultAgentRules,rule('question','allow')];
  const effective = [...shipped,...defaults,rule('browser','deny'),rule('skill','deny','browser')];
  if (agent?.id!==OPEN_CODE_AGENT || agent.mode!=='primary'
    || ![shipped,effective].some(expected=>isDeepStrictEqual(agent.permissions,expected)))
    throw new Error('OpenCode build agent has unexpected permissions');
  const saved = await server.api('GET','/api/permission/saved?'+new URLSearchParams({projectID:location.project.id}),{signal});
  if (!Array.isArray(saved?.data) || saved.data.some(grant=>typeof grant.projectID!=='string'||grant.projectID===location.project.id))
    throw new Error('OpenCode has saved permissions for this project');
}

// Allow a pre-questions ruleset only for the initial identity check on resume or deletion.
export function verifyOpenCodeSession(session,location,permissions,allowLegacy=false) {
  const legacy=allowLegacy && isDeepStrictEqual(session?.permissions,permissions.filter(p=>p.action!=='question'));
  if (!session || session.projectID!==location.project.id || !sameOpenCodePath(session.location?.directory,location.directory)
    || session.agent!==OPEN_CODE_AGENT || session.parentID || session.fork || session.time?.archived
    || (!legacy && !isDeepStrictEqual(session.permissions,permissions)))
    throw new Error('OpenCode session location, agent or permissions differ');
  return legacy;
}
