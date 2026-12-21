import {groups,isGroup,browserFamily,profileLabel} from './identity.mjs';

const api=globalThis.browser ?? chrome;
const el=id=>document.getElementById(id);
const ru=api.i18n.getUILanguage().startsWith('ru');
const t=(a,b)=>ru?a:b;
const modes=['off','one','all'];
if(!ru){
  document.documentElement.lang='en';
  ['Deny access','Only this tab','All tabs'].forEach((v,i)=>el(modes[i]).textContent=v);
  el('recipient').textContent='Agent';
  el('profileLabel').textContent='Profile label for the agent';
  el('profile').placeholder='For example, Work';
  el('hint').textContent='Agents can read, click and type as you. Both modes request site access for navigation. Only this tab follows this tab across sites until closed, without access to other tabs. Select it again after restarting your browser. All tabs persists across restarts and allows opening, switching, moving and closing current and future tabs. Denying access stops agents but may leave site permissions with the extension.';
}

const [tab]=await api.tabs.query({active:true,currentWindow:true});
if(tab.windowId>=0)el('window').textContent=t('Окно ','Window ')+tab.windowId;
const port=api.runtime.connect({name:'permission'});
const picker=el('picker'),toggle=el('toggle'),choices=el('choices');
const families={chrome:'Chrome',opera:'Opera',edge:'Edge',firefox:'Firefox'};
const groupOptions=[
  {id:groups.any,label:t('Любой агент','Any agent')},
  {id:groups.codex,label:'Codex'},
  {id:groups.claude,label:'Claude'}
];
const profile=el('profile');
let saved='',ready=false,readFailed=false;
let revision,generation=0,agents=[],chosen='',granted,manual=false,loading=true,pressed;
function closePicker(){
  picker.open=false;
  toggle.focus();
}
picker.onkeydown=e=>{
  if(e.key==='Escape' && picker.open){e.preventDefault();closePicker();return}
  if(!['ArrowDown','ArrowUp'].includes(e.key)||loading||!agents.length)return;
  e.preventDefault();
  picker.open=true;
  const i=agents.findIndex(a=>a.id===e.target.value);
  const next=i<0 ? Math.max(0,agents.findIndex(a=>a.id===chosen)) :
    (i+(e.key==='ArrowDown'?1:agents.length-1))%agents.length;
  choices.children[next].focus();
};
// Collapse after the outside click, so the mode buttons do not move between
// pointer-down and pointer-up (in particular when revoking access).
document.onclick=e=>{if(!picker.contains(e.target))picker.open=false};
function choose(run){
  if(loading)return;
  generation++;manual=true;chosen=run;
  el('notice').textContent='';
  closePicker();
  preview();
}
function renderChoices(next){
  choices.inert=loading;
  if(next.length===agents.length && next.every((a,i)=>
    a.id===agents[i].id && a.caption===agents[i].caption && a.label===agents[i].label))return;
  agents=next;
  pressed=null;
  choices.replaceChildren(...agents.map(a=>{
    const b=document.createElement('button');
    b.value=a.id;
    b.textContent=a.caption||a.label;
    if(isGroup(a.id))b.className=a.id===groups.any?'any':'provider';
    b.setAttribute('aria-pressed','false');
    b.onclick=()=>choose(a.id);
    return b;
  }));
}
function preview(){
  const index=agents.findIndex(a=>a.id===chosen);
  const candidate=agents[index];
  el('agent').textContent=candidate?.caption||candidate?.label||t('Выберите агента','Choose an agent');
  toggle.className=chosen===groups.any?'any':'';
  pressed?.setAttribute('aria-pressed','false');
  pressed=choices.children[index];
  pressed?.setAttribute('aria-pressed','true');
  const provider=chosen===groups.any?'':' '+candidate?.label;
  el('target').textContent=manual && !chosen ? t(
    'Получатель недоступен. Выберите заново.',
    'Recipient unavailable. Choose again.') : isGroup(chosen) ? t(
    'Все текущие и будущие агенты'+provider+' в этом Editor.',
    'All current and future'+provider+' agents in this Editor.') :
    candidate && chosen!==granted ? t('Выбран агент ','Selected agent ')+candidate.label : '';
  profile.disabled=!ready || readFailed || loading || !!granted;
  // Keep storage feedback independent of temporary notices and roster refreshes.
  if(readFailed){
    if(!granted)profile.value=saved='';
    el('profileHint').textContent=t('Не удалось прочитать метку. ','Could not read the saved label. ')+
      (granted && profile.value ? t('Показана действующая метка. ','Showing the current label. ')
        : t('Можно выдать доступ без метки. ','You can share without a label. '))+
      t('Для повтора откройте меню заново.','Reopen the menu to retry.');
  }else{
    el('profileHint').textContent=granted
      ? t('Для изменения запретите доступ.','Stop access to edit the label.')
      : t('Можно изменить. Сохранится в этом профиле.','Editable. Saved locally in this profile.');
  }
  const blocked=!ready || loading || !candidate || tab.incognito;
  el('one').disabled=blocked || !/^https?:\/\//.test(tab.url);
  el('all').disabled=blocked;
}
profile.oninput=()=>{generation++};
port.onMessage.addListener(state=>{
  const {mode,tab:allowed,domain,run,error,connection}=state;
  if(revision!==state.revision)generation++;
  revision=state.revision;
  const roster=state.agents;
  granted=run;
  el('browser').textContent=families[state.browser] ?? t('Браузер','Browser');
  if(granted)profile.value=saved=state.profile ?? '';
  loading=!!state.loading;
  renderChoices(state.supportsGroups ? [...groupOptions,...roster] : roster);
  for(const m of modes)el(m).setAttribute('aria-pressed',String(!state.revoking && m===mode));
  // Once the user has chosen, only another explicit choice can replace it.
  // Keep the current grant visible separately, even when the choice is lost.
  let next=chosen;
  if(!manual){
    next=isGroup(run) && state.supportsGroups ? run :
      !loading && roster.length===1 && (!run || roster[0].id===run) ? roster[0].id : '';
  }else if(chosen && !agents.some(a=>a.id===chosen))next='';
  if(loading || next!==chosen || error){
    generation++;
    el('notice').textContent='';
  }
  chosen=next;
  preview();
  const current=agents.find(a=>a.id===run) || groupOptions.find(a=>a.id===run);
  const detail=mode==='one' ? (domain || el('one').textContent)+(allowed==null || tab.id===allowed?'':t(' · в другой вкладке',' · another tab')) : el(mode).textContent;
  const provider=run===groups.any?'':' '+current?.label;
  const recipient=isGroup(run) ? t('Все агенты'+provider,'All'+provider+' agents') : current?.label ||
    (run && t('Агент вне сети · ','Offline agent · ')+run.slice(-8));
  const problem=error ? ({
    tab:t('Доступ приостановлен. Не удалось подтвердить вкладку. Выберите её заново.','Paused. Cannot verify this tab. Select it again.'),
    sites:t('Проверьте права на сайты и повторите выбор.','Check site permissions and select access again.'),
    storage:t('Не удалось загрузить разрешение. Проверьте хранилище.','Cannot load access settings. Check browser storage.'),
    session:t('Не удалось привязать вкладку к сеансу браузера.','Cannot bind this tab to the browser session.'),
    revoking:t('Отключено. Сохраняем запрет…','Disconnected. Saving denial…'),
    revoke:t('Запрет не сохранён. Повторите запрет. Если ошибка осталась, отключите расширение в браузере до перезапуска.','Denial not saved. Deny again. If this fails, disable the extension in the browser before restarting.'),
    binding:t('Другой Editor. Сохранённый доступ не передан.','Different Editor. Saved access was not transferred.'),
    offline:t('Проверьте установку и запуск Agents Chat.','Check that Agents Chat is installed and running.'),
    version:t('Нужна совместимая версия.','Incompatible version.'),
    restricted:t('Страница недоступна. Откройте обычный сайт.','Page unavailable. Open a normal website.'),
    profile:t('Проверьте метку и доступ к локальному хранилищу.','Check the label and local storage access.'),
    stopped:t('Доступ прекращён. Для нового выбора откройте меню заново.','Access stopped. Reopen the menu to share again.')
  }[error]||error) : '';
  const reminder=state.needsConsent && error!=='sites'?t('Выдайте доступ заново.','Select access again.'):'';
  const warning=[reminder,problem || (state.oversized?t('Список слишком велик. Доступны только группы.','List too large. Only groups are available.'):'')].filter(Boolean).join(' ');
  el('status').textContent=run?[
    (connection?t('Доступ · ','Access · '):t('Сохранено · ','Saved · '))+recipient,detail,
    connection ? t('Канал ','Channel ')+connection.slice(0,8) :
      (!warning || error==='offline') && t('Ждём подключения','Reconnecting'),warning
  ].filter(Boolean).join(' · '):warning || (loading?t('Подключение…','Connecting…'):agents.length?detail:t('Нет подключённых агентов.','No connected agents.'));
});
for(const mode of modes)el(mode).onclick=async()=>{
  const run=chosen,request=++generation;
  if(mode!=='off' && (loading || !run || !ready))return;
  el('notice').textContent='';
  if(mode==='off'){port.postMessage({mode});return}
  const label=readFailed?saved:profile.value.trim();
  if(label && !profileLabel(label)){
    el('notice').textContent=t('Уберите невидимые символы из метки и оставьте до 32 символов.',
      'Remove invisible characters and keep the label within 32 characters.');
    return;
  }
  {
    const ok=await api.permissions.request({origins:['http://*/*','https://*/*']}).catch(()=>false);
    if(request!==generation || run!==chosen)return;
    if(!ok){el('notice').textContent=t('Разрешение не получено. Доступ не изменился.','Permission was declined. Access is unchanged.');return}
  }
  port.postMessage({mode,run,revision,tab:tab.id,url:mode==='one'?tab.url:undefined,profile:label,saveProfile:label!==saved});
};
// Read once per menu. Revocation must also work during a slow or failed read.
try{
  const store=api.storage.local;
  const record=await store.get(['profile','defaultProfile']);
  if(!granted){
    let label=profileLabel(record.profile) || profileLabel(record.defaultProfile);
    if(!label){
      const browser=families[browserFamily(globalThis.navigator)] ?? t('Профиль','Profile');
      label=browser+' · '+crypto.randomUUID().slice(0,6).toUpperCase();
      // Never overwrite a name entered in another open window.
      await store.set({defaultProfile:label});
    }
    if(!granted)profile.value=saved=label;
  }
}catch{
  readFailed=true;
}
ready=true;
preview();
