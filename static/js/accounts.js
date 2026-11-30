// accounts.js — árvore sidebar, seleção de pasta, modal de contas

let folderCountsData = {};

// ── Folder defs ───────────────────────────────────────────────────────────────

// `role` é o role que o SERVIDOR (services/special_folders.detect_role,
// via FolderState.role em folderCountsData) atribuiu a cada pasta real —
// NUNCA mais um regex próprio do frontend (ver ROLE_FOR_DEF abaixo). Bug
// real: antes disso, o agrupamento visual usava um regex solto (`match`,
// que considerava qualquer pasta com "trash" no nome) enquanto o backend
// decidia "já é lixeira, pode apagar de vez" com uma regra mais estrita.
// Contas Gmail que acabam com duas pastas de lixeira (ex.: a usada pela
// interface web e uma "IMAP/Trash" separada que o Gmail cria pra clientes
// IMAP) caíam nessa fresta: a UI juntava as duas numa única "Lixeira",
// mas o backend só reconhecia uma delas como trash — "apagar todos" na
// outra não apagava de vez, só MOVIA pra pasta que o backend reconhecia,
// e como as duas aparecem juntas na mesma lista mesclada, as mensagens
// pareciam "não ter sumido" (continuavam ali, só que na outra pasta).
// Agrupar pelo role que o backend realmente usa garante que o que a UI
// mostra junto é exatamente o que o backend trata como "já descartável".
const FOLDER_DEFS = [
  { key: 'inbox',   label: 'Entrada',   icon: '📥' },
  { key: 'drafts',  label: 'Rascunhos', icon: '📝' },
  { key: 'sent',    label: 'Enviados',  icon: '📤' },
  { key: 'spam',    label: 'Spam',      icon: '🔥' },
  { key: 'trash',   label: 'Lixeira',   icon: '🗑'  },
  { key: 'archive', label: 'Arquivo',   icon: '📦' },
];

// key de FOLDER_DEFS -> role que o backend grava em FolderState.role
// (services/special_folders.py) — só 'spam' difere ('junk' no backend).
const ROLE_FOR_DEF = { inbox: 'inbox', drafts: 'drafts', sent: 'sent',
                        spam: 'junk', trash: 'trash', archive: 'archive' };

// ── Presets de provedor ───────────────────────────────────────────────────────

const PROVIDER_PRESETS = {
  gmail: {
    label: 'Gmail',
    imap_host: 'imap.gmail.com', imap_port: 993, imap_ssl: true,
    smtp_host: 'smtp.gmail.com', smtp_port: 587, smtp_ssl: false, smtp_tls: true,
    hint: 'Use uma Senha de App do Google (não a senha normal)',
  },
  outlook: {
    label: 'Outlook / Hotmail',
    imap_host: 'outlook.office365.com', imap_port: 993, imap_ssl: true,
    smtp_host: 'smtp.office365.com',    smtp_port: 587, smtp_ssl: false, smtp_tls: true,
    hint: 'Use sua senha normal do Microsoft 365',
  },
  yahoo: {
    label: 'Yahoo Mail',
    imap_host: 'imap.mail.yahoo.com', imap_port: 993, imap_ssl: true,
    smtp_host: 'smtp.mail.yahoo.com', smtp_port: 587, smtp_ssl: false, smtp_tls: true,
    hint: 'Use uma Senha de App do Yahoo',
  },
};

function applyProviderPreset(key) {
  const p = PROVIDER_PRESETS[key];
  if (!p) return;
  document.getElementById('af-imap-host').value  = p.imap_host;
  document.getElementById('af-imap-port').value  = p.imap_port;
  document.getElementById('af-imap-ssl').checked = p.imap_ssl;
  document.getElementById('af-smtp-host').value  = p.smtp_host;
  document.getElementById('af-smtp-port').value  = p.smtp_port;
  document.getElementById('af-smtp-ssl').checked = p.smtp_ssl;
  document.getElementById('af-smtp-tls').checked = p.smtp_tls;
  const hint = document.getElementById('provider-hint');
  if (hint) { hint.textContent = p.hint; hint.style.display = ''; }
  document.getElementById('af-username').focus();
}


// Badge de cada pasta mostra o total de mensagens sempre (cinza) e, quando
// tem não lida, um segundo badge destacado com esse número ao lado — exceto
// na Lixeira, onde não lida não diz muita coisa (mensagem já foi excluída,
// só interessa quantas tem lá no total).
function _folderBadgesHtml(total, unread, role) {
  if (!total) return '';
  let html = `<span class="folder-badge">${total}</span>`;
  if (unread > 0 && role !== 'trash') html += `<span class="folder-badge-unread">${unread}</span>`;
  return html;
}

// ── Carregamento ──────────────────────────────────────────────────────────────

async function loadAccounts() {
  const res = await api('/api/accounts');
  state.accounts = await res.json();
  renderComposeAccountSelect();
  renderAccountList();
  await loadAllFolderCounts();
  await refreshViewCounts();
  renderAccountTree();
}

async function loadAllFolderCounts() {
  folderCountsData = {};
  await Promise.all(state.accounts.map(async acc => {
    try {
      const res = await api(`/api/folders/counts?account_id=${acc.id}`);
      folderCountsData[acc.id] = await res.json();
    } catch(e) { folderCountsData[acc.id] = {}; }
  }));
}

async function refreshFolderCounts() {
  await loadAllFolderCounts();
  await refreshViewCounts();
  renderAccountTree();
}

// ── Visões unificadas (Fase 5.1) ───────────────────────────────────────────────

function selectUnifiedView(view) {
  state.currentView         = view;
  state.selectedAccountId   = null;
  state.selectedFolder      = null;
  state.selectedFolderReals = null;
  state.selectedEmailId     = null;
  state.pendingRemoveFromUnread = null;
  state.selectedIds.clear();
  state.currentPage         = 1;
  state.searchQuery         = '';
  state.imapSearchActive    = false;
  const si = document.getElementById('search-input');
  if (si) si.value = '';
  hideEmail();
  renderAccountTree();
  renderUnifiedViews();
  loadEmails();
}

function renderUnifiedViews() {
  document.querySelectorAll('.unified-view-item').forEach(el => {
    el.classList.toggle('active', el.dataset.view === state.currentView);
  });
}

async function refreshViewCounts() {
  try {
    const data = await (await api('/api/views/counts')).json();
    state.viewCounts = data;
  } catch (e) { return; }
  const setBadge = (id, n) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = n || '';
    el.style.display = n > 0 ? '' : 'none';
  };
  setBadge('view-badge-all',     state.viewCounts.all?.total     || 0);
  setBadge('view-badge-unread',  state.viewCounts.unread?.total  || 0);
  setBadge('view-badge-starred', state.viewCounts.starred?.total || 0);
}

// ── Árvore de contas ──────────────────────────────────────────────────────────

function getAccountUnread(accountId) {
  // Badge de 'novas mensagens' da conta = só a INBOX (role=inbox, Fase 2.3).
  // Antes somava o unread de TODAS as pastas exceto sent/draft — contava
  // mensagem não lida na Lixeira/Spam como se fosse novidade.
  const data = folderCountsData[accountId] || {};
  const entries = Object.entries(data);
  if (entries.some(([, c]) => c.role)) {
    return entries.reduce((s, [, c]) => s + (c.role === 'inbox' ? (c.unread || 0) : 0), 0);
  }
  // Fallback por nome, só usado se a conta ainda não tem role conhecido
  // (refresh_folder_roles nunca rodou) — exclui tudo que não é INBOX.
  const EXCLUDE = ['sent', 'draft', 'trash', 'lixeira', 'deleted', 'spam', 'junk', 'archive'];
  return entries.reduce((s, [folder, c]) => {
    const f = folder.toLowerCase();
    if (EXCLUDE.some(kw => f.includes(kw))) return s;
    return s + (c.unread || 0);
  }, 0);
}

function renderAccountTree() {
  const container = document.getElementById('account-tree');
  container.innerHTML = '';

  for (const acc of state.accounts) {
    const counts      = folderCountsData[acc.id] || {};
    const totalUnread = getAccountUnread(acc.id);
    const isCollapsed = settings.collapsedAccounts[acc.id] || false;
    const hasAuthFail = state.authFailed.has(acc.id);
    const hasError    = !!state.syncErrors[acc.id];
    const isSyncing   = state.syncingIds.has(acc.id);
    const forceCollapsed = hasAuthFail || isCollapsed;

    const node = document.createElement('div');
    node.className = 'account-node' + (forceCollapsed ? ' collapsed' : '');
    node.dataset.accId = acc.id;

    // Header
    const header = document.createElement('div');
    header.className = 'account-header'
      + (hasAuthFail ? ' has-auth-error' : hasError ? ' has-error' : '')
      + (isSyncing ? ' is-syncing' : '');
    header.title = hasAuthFail
      ? `Autenticação falhou: ${state.syncErrors[acc.id]}`
      : hasError ? `Erro: ${state.syncErrors[acc.id]}` : '';
    const icon = isSyncing ? '<span class="mini-spinner"></span>'
      : hasAuthFail ? '🔐' : hasError ? '⚠' : '✉';
    header.innerHTML = `
      <span class="account-toggle">▾</span>
      <span class="account-icon">${icon}</span>
      <span class="account-email" title="${esc(acc.email)}">${esc(acc.email)}</span>
      ${totalUnread > 0 && !hasAuthFail ? `<span class="account-badge">${totalUnread}</span>` : ''}
      ${hasAuthFail ? '<span class="auth-fail-badge" title="Clique em ↻ para tentar novamente">senha inválida</span>' : ''}
    `;
    header.onclick = () => toggleAccountCollapse(acc.id, node);

    // Retry button
    if (hasError || hasAuthFail) {
      const retryBtn = document.createElement('button');
      retryBtn.className = 'account-retry-btn';
      retryBtn.textContent = '↻';
      retryBtn.title = hasAuthFail ? 'Tentar novamente com nova senha' : 'Tentar novamente';
      retryBtn.onclick = e => {
        e.stopPropagation();
        state.authFailed.delete(acc.id);
        state.syncErrors[acc.id] = null;
        renderAccountTree();
        api(`/api/accounts/${acc.id}/idle-restart`, { method: 'POST' });
      };
      header.appendChild(retryBtn);
    }

    // Pastas
    const foldersDiv = document.createElement('div');
    foldersDiv.className = 'account-folders';
    if (!forceCollapsed) foldersDiv.style.maxHeight = '500px';

    const seen = new Set();
    const realFolderKeys = Object.keys(counts);

    for (const def of FOLDER_DEFS) {
      const matching = realFolderKeys.filter(f => counts[f]?.role === ROLE_FOR_DEF[def.key]);
      matching.forEach(f => seen.add(f));
      const totalC  = matching.reduce((s, f) => s + (counts[f]?.total  || 0), 0);
      const unreadC = matching.reduce((s, f) => s + (counts[f]?.unread || 0), 0);
      if (totalC === 0 && def.key !== 'inbox') continue;
      const realList = matching.length ? matching : (def.key === 'inbox' ? ['INBOX'] : []);
      if (!realList.length) continue;
      const isActive = state.selectedAccountId === acc.id && state.selectedFolder === def.key;
      const folderEl = document.createElement('div');
      folderEl.className = 'folder-item' + (isActive ? ' active' : '');
      folderEl.innerHTML = `
        <span class="folder-icon">${def.icon}</span>
        <span class="folder-name">${def.label}</span>
        ${_folderBadgesHtml(totalC, unreadC, def.key)}
      `;
      folderEl.onclick = () => selectFolder(acc.id, def.key, realList);
      foldersDiv.appendChild(folderEl);
    }

    for (const real of realFolderKeys) {
      if (seen.has(real)) continue;
      const c = counts[real] || { total: 0, unread: 0 };
      if (c.total === 0) continue;
      const isActive = state.selectedAccountId === acc.id && state.selectedFolder === real;
      const folderEl = document.createElement('div');
      folderEl.className = 'folder-item' + (isActive ? ' active' : '');
      folderEl.innerHTML = `
        <span class="folder-icon">📁</span>
        <span class="folder-name">${esc(real)}</span>
        ${_folderBadgesHtml(c.total, c.unread, c.role)}
      `;
      folderEl.onclick = () => selectFolder(acc.id, real, [real]);
      foldersDiv.appendChild(folderEl);
    }

    node.appendChild(header);
    node.appendChild(foldersDiv);
    container.appendChild(node);
  }

  if (!state.accounts.length) {
    container.innerHTML = '<div style="padding:16px;color:var(--muted);font-size:12px;">Nenhuma conta. Clique em ⚙ Gerenciar contas.</div>';
  }
  renderUnifiedViews();
}

function toggleAccountCollapse(accId, node) {
  settings.collapsedAccounts[accId] = !settings.collapsedAccounts[accId];
  saveSettings();
  node.classList.toggle('collapsed', settings.collapsedAccounts[accId]);
  const foldersDiv = node.querySelector('.account-folders');
  foldersDiv.style.maxHeight = settings.collapsedAccounts[accId] ? '0' : '500px';
}

// ── Seleção de pasta ──────────────────────────────────────────────────────────

function selectFolder(accountId, folderKey, realFolders) {
  state.currentView         = null;
  state.pendingRemoveFromUnread = null;
  state.selectedAccountId   = accountId;
  state.selectedFolder      = folderKey;
  state.selectedFolderReals = realFolders;
  state.selectedEmailId     = null;
  state.selectedIds.clear();
  state.currentPage   = 1;
  state.searchQuery   = '';
  state.imapSearchActive = false;
  const si = document.getElementById('search-input');
  if (si) si.value = '';
  hideEmail();
  renderAccountTree();
  loadEmails();

  // Fase 2.5: abrir a pasta dispara uma sync incremental avulsa dela — não
  // bloqueia a lista (que já veio do cache local), só adianta a próxima
  // atualização em vez de esperar o IDLE (só INBOX) ou o poll (120s).
  for (const folder of realFolders) {
    api(`/api/accounts/${accountId}/folders/${encodeURIComponent(folder)}/sync`,
        { method: 'POST' }).catch(() => {});
  }
}

// ── Modal de contas ───────────────────────────────────────────────────────────

function openAccountModal() {
  state.editAccountId = null;
  clearAccountForm();
  document.getElementById('account-form-title').textContent = 'Adicionar conta';
  renderAccountList();
  document.getElementById('account-modal').classList.add('open');
}

function closeAccountModal() {
  document.getElementById('account-modal').classList.remove('open');
}

function renderComposeAccountSelect() {
  const sel = document.getElementById('compose-account-select');
  sel.innerHTML = state.accounts.map(a =>
    `<option value="${a.id}">${esc(a.name)} &lt;${esc(a.email)}&gt;</option>`
  ).join('');
}

function renderAccountList() {
  const list = document.getElementById('account-list');
  if (!state.accounts.length) {
    list.innerHTML = '<div style="color:var(--muted);font-size:12px;margin-bottom:12px;">Nenhuma conta cadastrada</div>';
    return;
  }
  list.innerHTML = state.accounts.map(a => `
    <div class="account-list-item-wrap">
      <div class="account-list-item">
        <div class="account-list-info">
          <div class="account-list-name">${esc(a.name)}</div>
          <div class="account-list-email">${esc(a.email)}</div>
          ${a.conf_file ? `<div class="account-list-conf">📄 ${esc(a.conf_file)}</div>` : ''}
        </div>
        <button class="btn btn-ghost" style="padding:4px 9px;font-size:11px" onclick="toggleFolderRolesPanel(${a.id})">📁 Pastas</button>
        <button class="btn btn-ghost" style="padding:4px 9px;font-size:11px" onclick="editAccount(${a.id})">Editar</button>
        <button class="btn btn-danger" style="padding:4px 9px;font-size:11px" onclick="deleteAccount(${a.id})">Remover</button>
        <button class="btn btn-purge" style="padding:4px 9px;font-size:11px" onclick="purgeAccount(${a.id})">🗑 Limpar</button>
      </div>
      <div class="folder-roles-panel" id="folder-roles-panel-${a.id}" style="display:none"></div>
    </div>`).join('');
}

// ── Marcação manual de role por pasta (igual ao Thunderbird: "Usar esta
// pasta para...") ────────────────────────────────────────────────────────────
// Existe porque nem SPECIAL-USE nem XLIST nem nome resolvem toda conta —
// bug real: um label comum do Gmail (só porque tinha "trash" no nome) foi
// tratado como lixeira de verdade pela detecção automática. Em vez de
// tentar adivinhar cada vez mais casos por regex, o usuário resolve a
// ambiguidade uma vez aqui, manualmente, e o override vence pra sempre
// (ver FolderState.effective_role no backend).

const ROLE_LABELS = {
  '':       '— automático —',
  'none':   'Nenhum (pasta normal)',
  'inbox':  'Entrada', 'sent': 'Enviados', 'drafts': 'Rascunhos',
  'junk':   'Spam', 'trash': 'Lixeira', 'archive': 'Arquivo',
};

async function toggleFolderRolesPanel(accountId) {
  const panel = document.getElementById(`folder-roles-panel-${accountId}`);
  if (!panel) return;
  if (panel.style.display !== 'none') { panel.style.display = 'none'; return; }

  panel.style.display = 'block';
  panel.innerHTML = '<div class="folder-roles-loading">Carregando pastas...</div>';
  let counts = {};
  try {
    const res = await api(`/api/folders/counts?account_id=${accountId}`);
    counts = await res.json();
  } catch (e) {
    panel.innerHTML = '<div class="folder-roles-loading">Erro ao carregar pastas.</div>';
    return;
  }
  const names = Object.keys(counts).sort();
  if (!names.length) {
    panel.innerHTML = '<div class="folder-roles-loading">Nenhuma pasta sincronizada ainda.</div>';
    return;
  }
  panel.innerHTML = names.map(name => {
    const c = counts[name];
    const detectedLabel = c.role_detected ? ROLE_LABELS[c.role_detected] : '— nenhum —';
    return `
      <div class="folder-role-row">
        <span class="folder-role-name" title="${esc(name)}">${esc(name)}</span>
        <span class="folder-role-detected">detectado: ${esc(detectedLabel)}</span>
        <select class="form-input folder-role-select" data-account="${accountId}" data-folder="${esc(name)}"
                onchange="setFolderRoleOverride(this)">
          ${Object.entries(ROLE_LABELS).map(([val, label]) =>
            `<option value="${val}" ${(c.role_override || '') === val ? 'selected' : ''}>${esc(label)}</option>`
          ).join('')}
        </select>
      </div>`;
  }).join('');
}

async function setFolderRoleOverride(selectEl) {
  const accountId = selectEl.dataset.account;
  const folder     = selectEl.dataset.folder;
  const value       = selectEl.value || null;   // '' ("automático") -> limpa o override
  try {
    const res = await api(`/api/accounts/${accountId}/folders/${encodeURIComponent(folder)}/role`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: value }),
    });
    if (!res.ok) throw new Error('rejeitado');
    toast(`Pasta "${folder}": ${value ? ROLE_LABELS[value] : 'voltou pro automático'}`, 'success');
    refreshFolderCounts();
  } catch (e) {
    toast('Erro ao marcar a pasta', 'error');
  }
}

function editAccount(id) {
  const a = state.accounts.find(x => x.id === id); if (!a) return;
  state.editAccountId = id;
  document.getElementById('af-name').value       = a.name;
  document.getElementById('af-email').value      = a.email;
  document.getElementById('af-username').value   = a.username;
  document.getElementById('af-password').value   = '';
  document.getElementById('af-imap-host').value  = a.imap_host;
  document.getElementById('af-imap-port').value  = a.imap_port;
  document.getElementById('af-imap-ssl').checked = a.imap_ssl;
  document.getElementById('af-smtp-host').value  = a.smtp_host;
  document.getElementById('af-smtp-port').value  = a.smtp_port;
  document.getElementById('af-smtp-ssl').checked = a.smtp_ssl;
  document.getElementById('af-smtp-tls').checked = a.smtp_tls;
  document.getElementById('af-save-sent-copy').checked = a.save_sent_copy !== false;
  _setMarkerColorField(a.marker_color || null);
  document.getElementById('account-form-title').textContent = 'Editar conta';
}

// ── Cor do marcador (visões unificadas) ────────────────────────────────────────

function _setMarkerColorField(color) {
  const input = document.getElementById('af-marker-color');
  input.dataset.custom = color ? '1' : '0';
  input.value = color || '#6c8cff';
}

function useAutoMarkerColor() {
  _setMarkerColorField(null);
}

document.addEventListener('DOMContentLoaded', () => {
  const colorInput = document.getElementById('af-marker-color');
  if (colorInput) colorInput.addEventListener('input', () => { colorInput.dataset.custom = '1'; });
  const autoLink = document.getElementById('af-marker-color-default');
  if (autoLink) autoLink.addEventListener('click', useAutoMarkerColor);
});

async function deleteAccount(id) {
  if (!await customConfirm('Remover esta conta? Os e-mails serão mantidos.')) return;
  await api(`/api/accounts/${id}`, { method: 'DELETE' });
  if (state.selectedAccountId === id) state.selectedAccountId = null;
  await loadAccounts(); loadEmails(); toast('Conta removida', 'success');
}

async function purgeAccount(id) {
  const a = state.accounts.find(x => x.id === id);
  const ok = await customConfirm(
    `Limpar "${a?.name}"? Remove conta E TODOS OS E-MAILS permanentemente.`,
    { checkboxLabel: 'Sim, tenho certeza — não tem como desfazer', danger: true, okLabel: 'Limpar tudo' }
  );
  if (!ok) return;
  await api(`/api/accounts/${id}/purge`, { method: 'DELETE' });
  if (state.selectedAccountId === id) { state.selectedAccountId = null; hideEmail(); }
  await loadAccounts(); loadEmails(); toast('Conta e e-mails removidos', 'success');
}

function clearAccountForm() {
  ['af-name','af-email','af-username','af-password',
   'af-imap-host','af-imap-port','af-smtp-host','af-smtp-port'].forEach(id =>
    document.getElementById(id).value = '');
  document.getElementById('af-imap-ssl').checked = true;
  document.getElementById('af-smtp-ssl').checked = false;
  document.getElementById('af-smtp-tls').checked = true;
  document.getElementById('af-imap-port').value  = 993;
  document.getElementById('af-smtp-port').value  = 587;
  document.getElementById('af-save-sent-copy').checked = true;
  _setMarkerColorField(null);
}

async function saveAccount() {
  const data = {
    name: document.getElementById('af-name').value.trim(),
    email: document.getElementById('af-email').value.trim(),
    username: document.getElementById('af-username').value.trim(),
    password: document.getElementById('af-password').value,
    imap_host: document.getElementById('af-imap-host').value.trim(),
    imap_port: parseInt(document.getElementById('af-imap-port').value),
    imap_ssl: document.getElementById('af-imap-ssl').checked,
    smtp_host: document.getElementById('af-smtp-host').value.trim(),
    smtp_port: parseInt(document.getElementById('af-smtp-port').value),
    smtp_ssl: document.getElementById('af-smtp-ssl').checked,
    smtp_tls: document.getElementById('af-smtp-tls').checked,
    save_sent_copy: document.getElementById('af-save-sent-copy').checked,
    marker_color: document.getElementById('af-marker-color').dataset.custom === '1'
      ? document.getElementById('af-marker-color').value : null,
  };
  if (!data.name || !data.email || !data.imap_host || !data.smtp_host) {
    toast('Preencha todos os campos obrigatórios', 'error'); return;
  }
  const res = state.editAccountId
    ? await api(`/api/accounts/${state.editAccountId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data) })
    : (() => {
        if (!data.password) { toast('Senha obrigatória para nova conta', 'error'); return null; }
        return api('/api/accounts', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(data) });
      })();
  if (!res) return;
  if (res.ok) {
    toast('Conta salva!', 'success');
    await loadAccounts(); clearAccountForm();
    state.editAccountId = null;
    document.getElementById('account-form-title').textContent = 'Adicionar conta';
    renderAccountList();
  } else {
    toast((await res.json()).error || 'Erro ao salvar', 'error');
  }
}

async function testAccount() {
  const btn = document.getElementById('af-test-btn');
  btn.textContent = 'Testando...'; btn.disabled = true;
  try {
    if (state.editAccountId) {
      const r = await (await api(`/api/accounts/${state.editAccountId}/test`, { method: 'POST' })).json();
      r.ok ? toast('✓ Conexão bem-sucedida!', 'success') : toast(r.errors.join(' | '), 'error');
    } else {
      const data = {
        name: document.getElementById('af-name').value.trim(),
        email: document.getElementById('af-email').value.trim(),
        username: document.getElementById('af-username').value.trim(),
        password: document.getElementById('af-password').value,
        imap_host: document.getElementById('af-imap-host').value.trim(),
        imap_port: parseInt(document.getElementById('af-imap-port').value),
        imap_ssl: document.getElementById('af-imap-ssl').checked,
        smtp_host: document.getElementById('af-smtp-host').value.trim(),
        smtp_port: parseInt(document.getElementById('af-smtp-port').value),
        smtp_ssl: document.getElementById('af-smtp-ssl').checked,
        smtp_tls: document.getElementById('af-smtp-tls').checked,
      };
      const cr = await api('/api/accounts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data) });
      if (!cr.ok) { toast('Preencha todos os campos para testar', 'error'); return; }
      const acc = await cr.json();
      const r = await (await api(`/api/accounts/${acc.id}/test`, { method: 'POST' })).json();
      r.ok ? toast('✓ Conexão bem-sucedida!', 'success') : toast(r.errors.join(' | '), 'error');
      await api(`/api/accounts/${acc.id}`, { method: 'DELETE' });
      await loadAccounts();
    }
  } finally {
    btn.textContent = '🔌 Testar'; btn.disabled = false;
  }
}

async function syncConf() {
  const btn = document.getElementById('sync-conf-btn');
  btn.disabled = true; btn.textContent = '⟳ Sincronizando...';
  try {
    const data = await (await api('/api/accounts/sync-conf', { method: 'POST' })).json();
    const parts = [];
    if (data.created.length) parts.push(`${data.created.length} criada(s)`);
    if (data.updated.length) parts.push(`${data.updated.length} atualizada(s)`);
    if (data.deleted.length) parts.push(`${data.deleted.length} removida(s)`);
    if (data.errors.length) toast(`Erros: ${data.errors.join(' | ')}`, 'error');
    else toast(parts.length ? parts.join(', ') : 'Nenhuma alteração', 'success');
    await loadAccounts();
  } catch(e) { toast('Erro ao sincronizar contas', 'error'); }
  finally { btn.disabled = false; btn.textContent = '⟳ Ler arquivos .conf'; }
}

// ── Mobile sidebar ─────────────────────────────────────────────────────────────
function openSidebar() {
  document.getElementById('sidebar').classList.add('open');
  document.getElementById('sidebar-overlay').classList.add('visible');
}

function closeSidebar() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebar-overlay').classList.remove('visible');
}