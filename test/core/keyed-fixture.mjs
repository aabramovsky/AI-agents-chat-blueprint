// This fixture cuts over ONLY the disposable conversation it created.
// Use the same offline transfer as the installer, without an installed Editor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {finishEditorMail,prepareEditorMail} from '../../bootstrap/editor-mail.mjs';
import {openChat} from '../../src/core/chat.mjs';
import {core} from '../../src/editor/chat-bridge.mjs';
import {scratch,cleanup} from './helpers.mjs';

export const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
export function fixture(layout=2) {
  const folder = scratch('keyed'), root = path.join(folder,'conversation');
  const chatId = 'chat-00000000000000ab';
  let backup;
  const target = path.join(root,'.mail-v3');
  const file = path.join(target,'state','receipts.sqlite');
  fs.mkdirSync(root);
  const installation = layout===2 ? {editorMailLayout:2,application:path.join(folder,'Application'),home:folder,rootId:'probe'} : null;
  core.create(root,{chatId,installation});
  for (const id of ['a','b']) core.join(root,{chatId,id,harness:'editor:fake',role:id});
  const old = openChat(root);

  function cutover() {
    const {state,store} = old;
    assert.equal(state.isolated,layout===2);
    const base = fs.realpathSync(folder);
    for (const dir of [root,state.localDir,store.gitDir]) {
      const rel = path.relative(base,fs.realpathSync(dir));
      assert(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    }
    const roots=[{root,id:chatId}];
    const plan=state.withLock(()=>state.withLock(()=>prepareEditorMail(roots,undefined,3)),'bridge-import.d');
    backup=path.join(root,plan[0].folder);
    finishEditorMail(roots,plan,{},false,3);
    return openChat(root);
  }
  return {folder,root,chatId,get backup(){return backup;},file,old,cutover,
    dispose:async()=>{await Promise.resolve(); cleanup(folder);}};
}
