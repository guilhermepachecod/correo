// emails.js — lista de e-mails, sort, diff animado, bulk, scroll infinito

// ── Sort ──────────────────────────────────────────────────────────────────────

function setSortBy(col) {
  if (state.sortBy === col) state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc';
  else { state.sortBy = col; state.sortDir = col === 'date' ? 'desc' : 'asc'; }
  updateSortArrows();
  state.emails = sortEmails(state.emails);
  renderEmailList();
}

function updateSortArrows() {
  ['from', 'subject', 'date'].forEach(col => {
    const el  = document.getElementById(`sort-${col}-arrow`);
    const hdr = document.getElementById(`sort-${col}`);
    if (!el || !hdr) return;
    if (state.sortBy === col) {
      el.textContent = state.sortDir === 'asc' ? '▲' : '▼';
      hdr.classList.add('sorted');
    } else {
      el.textContent = '';
      hdr.classList.remove('sorted');
    }
  });
}

function sortEmails(emails) {
  return [...emails].sort((a, b) => {
    let va, vb;
    if (state.sortBy === 'date') {
      va = new Date(a.date).getTime(); vb = new Date(b.date).getTime();
    } else if (state.sortBy === 'from') {
      va = (a.from_name || a.from_addr || '').toLowerCase();
      vb = (b.from_name || b.from_addr || '').toLowerCase();
    } else {
      va = (a.subject || '').toLowerCase();
      vb = (b.subject || '').toLowerCase();
    }
    if (va < vb) return state.sortDir === 'asc' ? -1 : 1;
    if (va > vb) return state.sortDir === 'asc' ?  1 : -1;
    return 0;
  });
}

// ── Carregamento ──────────────────────────────────────────────────────────────

function _initScrollInfinite() {
  const list = document.getElementById('email-list');
  if (!list) return;
  list.addEventListener('scroll', () => {
    if (!state.hasMore || state.isLoadingMore) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 120) {
      state.currentPage++;
      loadEmails(true);
    }
  });
}

async function loadEmails(append = false, silent = false) {
  const loading = document.getElementById('list-loading');
  const empty   = document.getElementById('list-empty');

  if (!append) {
    state.currentPage = 1;
    state.hasMore = false;
    // silent=true: atualização em background (chegou e-mail novo, IDLE
    // ressincronizou) — não mostra o spinner de carregamento cheio, só
    // troca o conteúdo da lista por baixo (_applyEmailDiff já é suave).
    if (!silent) { loading.style.display = 'flex'; empty.style.display = 'none'; }
  } else {
    if (state.isLoadingMore || !state.hasMore) return;
    state.isLoadingMore = true;
    _showBottomSpinner(true);
  }

  const accountId = state.selectedAccountId;
  const folders   = state.selectedFolderReals?.length ? state.selectedFolderReals : ['INBOX'];
  const PER_PAGE  = 50;

  try {
    let all = [], anyHasMore = false, totalCount = 0;
    if (state.currentView) {
      // Visão unificada: um único request agrega todas as contas pelo role
      // da pasta no servidor (não precisa iterar pasta por pasta aqui).
      const params = new URLSearchParams({ view: state.currentView, page: state.currentPage, per_page: PER_PAGE });
      if (state.searchQuery) params.set('search', state.searchQuery);
      const data = await (await api(`/api/emails?${params}`)).json();
      all = data.emails;
      anyHasMore = data.page < data.pages;
      totalCount = data.total;
    } else {
      for (const folder of folders) {
        const params = new URLSearchParams({ folder, page: state.currentPage, per_page: PER_PAGE });
        if (accountId) params.set('account_id', String(accountId));
        if (state.searchQuery) params.set('search', state.searchQuery);
        const data = await (await api(`/api/emails?${params}`)).json();
        all = all.concat(data.emails);
        if (data.page < data.pages) anyHasMore = true;
        totalCount += data.total;
      }
    }
    state.hasMore     = anyHasMore;
    // Total real (vem do servidor via FolderState.server_total quando
    // disponível — ver routes/emails.py) — nunca só "quantas linhas já
    // carregamos na tela", senão uma pasta com milhares de mensagens mostra
    // um número que só cresce 50 em 50 conforme rola, sem dizer o total real.
    state.totalEmails = totalCount;
    const sorted  = sortEmails(all);

    if (append) {
      const existingIds = new Set(state.emails.map(e => e.id));
      const fresh = sorted.filter(e => !existingIds.has(e.id));
      state.emails = state.emails.concat(fresh);
      _appendEmailItems(fresh);
    } else {
      _applyEmailDiff(sorted);
    }
    _updateEmailCountBar();
  } catch(e) {
    if (!silent) toast('Erro ao carregar e-mails', 'error');
  } finally {
    loading.style.display = 'none';
    state.isLoadingMore = false;
    _showBottomSpinner(false);
  }
}

function _updateEmailCountBar() {
  const bar = document.getElementById('email-count-bar');
  if (!bar) return;
  if (!state.emails.length) { bar.textContent = 'Nenhum e-mail'; return; }
  const total = state.totalEmails || state.emails.length;
  bar.textContent = state.hasMore
    ? `Mostrando ${state.emails.length} de ${total} e-mails — role para carregar mais`
    : `${total} e-mail${total !== 1 ? 's' : ''}`;
}

function _showBottomSpinner(show) {
  let el = document.getElementById('list-bottom-spinner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'list-bottom-spinner';
    el.style.cssText = 'display:none;justify-content:center;padding:10px;color:var(--muted);font-size:12px;gap:8px;align-items:center;';
    el.innerHTML = '<div class="spinner"></div> Carregando mais...';
    document.getElementById('email-list').appendChild(el);
  }
  el.style.display = show ? 'flex' : 'none';
}

// ── Diff animado ──────────────────────────────────────────────────────────────

let _lastRenderedView = undefined;

function _applyEmailDiff(newEmails) {
  const container = document.getElementById('email-list');
  const empty     = document.getElementById('list-empty');
  _syncEmailListHeaderForView();

  // Trocar de visão unificada <-> conta única muda se a coluna de conta
  // existe ou não — uma linha já no DOM (reaproveitada pelo diff porque o
  // id bate) ficaria com o HTML antigo, sem essa coluna atualizada. Força
  // reconstrução total só nesse caso específico (troca de visão), não a
  // cada atualização silenciosa de dentro da mesma visão.
  if (_lastRenderedView !== state.currentView) {
    container.querySelectorAll('.email-item').forEach(el => el.remove());
  }
  _lastRenderedView = state.currentView;

  const oldMap    = new Map(state.emails.map(e => [e.id, e]));
  const newMap    = new Map(newEmails.map(e => [e.id, e]));
  state.emails    = newEmails;

  if (!newEmails.length) {
    container.querySelectorAll('.email-item').forEach(el => el.remove());
    empty.style.display = 'flex';
    renderBulkBar();
    return;
  }
  empty.style.display = 'none';

  // Remove os que saíram
  container.querySelectorAll('.email-item').forEach(el => {
    if (!newMap.has(parseInt(el.dataset.id))) {
      el.classList.add('removing');
      setTimeout(() => el.remove(), 200);
    }
  });

  // Insere/atualiza na ordem correta
  let prevEl = null;
  for (const email of newEmails) {
    let item = container.querySelector(`.email-item[data-id="${email.id}"]`);
    if (!item) {
      item = _buildEmailItem(email);
      item.classList.add('appearing');
      if (prevEl) prevEl.insertAdjacentElement('afterend', item);
      else container.prepend(item);
      requestAnimationFrame(() => requestAnimationFrame(() => item.classList.remove('appearing')));
    } else {
      const old = oldMap.get(email.id);
      if (old) {
        if (old.is_read !== email.is_read) {
          item.classList.toggle('unread', !email.is_read);
          const dot = item.querySelector('.dot-unread, .dot-read');
          if (dot) dot.className = email.is_read ? 'dot-read' : 'dot-unread';
        }
        if (old.is_starred !== email.is_starred) {
          const star = item.querySelector('.icon-star');
          if (star) star.classList.toggle('starred', email.is_starred);
        }
      }
      if (prevEl && prevEl.nextElementSibling !== item)
        prevEl.insertAdjacentElement('afterend', item);
    }
    item.classList.toggle('active',   email.id === state.selectedEmailId);
    item.classList.toggle('selected', state.selectedIds.has(email.id));
    prevEl = item;
  }
  renderBulkBar();
}

function _appendEmailItems(emails) {
  const container = document.getElementById('email-list');
  const spinner   = document.getElementById('list-bottom-spinner');
  for (const email of emails) {
    const item = _buildEmailItem(email);
    if (spinner) container.insertBefore(item, spinner);
    else container.appendChild(item);
  }
  renderBulkBar();
}

// Remove um item da lista com animação, sem recarregar nada do servidor —
// usado quando a mensagem deixa de pertencer à visão atual (ex: marcada
// como lida na visão "Não lidos").
function _dropFromList(emailId) {
  state.emails = state.emails.filter(e => e.id !== emailId);
  const el = document.querySelector(`.email-item[data-id="${emailId}"]`);
  if (el) { el.classList.add('removing'); setTimeout(() => el.remove(), 200); }
  _updateEmailCountBar();
}

// ── Marcador de conta (visões unificadas) ──────────────────────────────────────

function _accountColor(accountId) {
  const acc = state.accounts.find(a => a.id === accountId);
  if (acc?.marker_color) return acc.marker_color;
  const key = acc ? acc.email : String(accountId);
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return `hsl(${hash % 360}, 60%, 55%)`;
}

function _accountLabel(accountId) {
  const acc = state.accounts.find(a => a.id === accountId);
  return acc ? acc.email : '';
}

// Pedido do usuário: nas visões unificadas não dava pra saber de qual
// conta uma mensagem chegou — só existia o pontinho colorido (sutil
// demais, precisa passar o mouse pro título aparecer). Essa é a versão
// textual, curta o bastante pra caber numa coluna da lista.
function _accountShortLabel(accountId) {
  const acc = state.accounts.find(a => a.id === accountId);
  if (!acc) return '';
  return (acc.email || '').split('@')[0];
}

function _syncEmailListHeaderForView() {
  const header = document.getElementById('email-list-header');
  if (header) header.classList.toggle('show-account-col', !!state.currentView);
}

// ── Construção de item ────────────────────────────────────────────────────────

function _buildEmailItem(email) {
  const hasThread = !!(email.thread_id);
  const item = document.createElement('div');
  item.className = 'email-item'
    + (email.is_read ? '' : ' unread')
    + (email.id === state.selectedEmailId ? ' active' : '')
    + (state.selectedIds.has(email.id) ? ' selected' : '')
    + (state.currentView ? ' show-account-col' : '');
  item.dataset.id = email.id;
  if (email.thread_id) item.dataset.threadId = email.thread_id;
  item.innerHTML = `
    <div class="ei-check-col">
      <input type="checkbox" class="ei-checkbox" ${state.selectedIds.has(email.id) ? 'checked' : ''}
        onclick="toggleSelect(event,${email.id})">
    </div>
    <div class="ei-icons-col">
      ${email.is_read ? '<span class="dot-read"></span>' : '<span class="dot-unread"></span>'}
      <span class="icon-star ${email.is_starred ? 'starred' : ''}" onclick="quickStar(event,${email.id})">★</span>
      ${email.has_attachments ? '<span class="icon-attach">📎</span>' : ''}
      ${state.currentView ? `<span class="ei-account-dot" style="background:${_accountColor(email.account_id)}" title="${esc(_accountLabel(email.account_id))}"></span>` : ''}
    </div>
    ${state.currentView ? `<div class="ei-account-col" style="color:${_accountColor(email.account_id)}" title="${esc(_accountLabel(email.account_id))}">${esc(_accountShortLabel(email.account_id))}</div>` : ''}
    <div class="ei-from">${esc(email.from_name || email.from_addr)}</div>
    <div class="ei-subject">
      ${esc(email.subject)}
      ${hasThread ? '<span class="thread-indicator" title="Ver conversa">💬</span>' : ''}
    </div>
    <div class="ei-date">${fmtDate(email.date)}</div>
  `;
  item.onclick = e => {
    if (e.target.classList.contains('ei-checkbox') ||
        e.target.classList.contains('icon-star')) return;
    if (e.target.classList.contains('thread-indicator')) { openThread(email); return; }
    openEmail(email.id);
  };
  return item;
}

function renderEmailList() {
  const container = document.getElementById('email-list');
  const empty     = document.getElementById('list-empty');
  _syncEmailListHeaderForView();
  _lastRenderedView = state.currentView;
  container.querySelectorAll('.email-item').forEach(e => e.remove());
  if (!state.emails.length) { empty.style.display = 'flex'; return; }
  empty.style.display = 'none';
  for (const email of state.emails) container.appendChild(_buildEmailItem(email));
  renderBulkBar();
}

// ── Patch cirúrgico ───────────────────────────────────────────────────────────

function _patchEmailItem(emailId, changes) {
  const item = document.querySelector(`.email-item[data-id="${emailId}"]`);
  if (!item) return;
  if ('is_read' in changes) {
    item.classList.toggle('unread', !changes.is_read);
    const dot = item.querySelector('.dot-unread, .dot-read');
    if (dot) dot.className = changes.is_read ? 'dot-read' : 'dot-unread';
  }
  if ('is_starred' in changes) {
    const star = item.querySelector('.icon-star');
    if (star) star.classList.toggle('starred', changes.is_starred);
  }
}

// ── Quick star ────────────────────────────────────────────────────────────────

async function quickStar(e, id) {
  e.stopPropagation();
  const data = await (await api(`/api/emails/${id}/star`, { method: 'POST' })).json();
  const le = state.emails.find(x => x.id === id);
  if (le) { le.is_starred = data.starred; _patchEmailItem(id, { is_starred: data.starred }); }
  if (state.selectedEmailId === id) {
    const btn = document.getElementById('ev-star-btn');
    if (btn) { btn.textContent = data.starred ? '★ Marcado' : '☆ Marcar'; btn.style.color = data.starred ? 'var(--amber)' : ''; }
  }
}

// ── Seleção / Bulk ────────────────────────────────────────────────────────────

function toggleSelect(e, id) {
  e.stopPropagation();
  if (state.selectedIds.has(id)) state.selectedIds.delete(id);
  else state.selectedIds.add(id);
  document.querySelector(`.email-item[data-id="${id}"]`)?.classList.toggle('selected', state.selectedIds.has(id));
  renderBulkBar();
}

function selectAll() {
  state.emails.forEach(e => state.selectedIds.add(e.id));
  renderEmailList();
  if (state.hasMore) toast(`${state.emails.length} selecionados (só da página atual — role para carregar mais)`, 'info');
}
function deselectAll() { state.selectedIds.clear(); renderEmailList(); }

function renderBulkBar() {
  const wrap = document.getElementById('list-actions');
  const n    = state.selectedIds.size;
  // #la-default-group e #bulk-bar vivem dentro da MESMA barra — troca só
  // qual grupo de botões aparece, a barra em si nunca aparece/desaparece
  // nem muda de altura (era isso que empurrava a lista pra baixo/cima).
  wrap.classList.toggle('selecting', n > 0);
  if (n) document.getElementById('bulk-count').textContent = `${n} selecionado(s)`;
}

async function bulkAction(action) {
  const ids = [...state.selectedIds]; if (!ids.length) return;
  const L = { delete: 'Excluir', mark_spam: 'Marcar como spam',
              mark_read: 'Marcar como lido', mark_unread: 'Marcar como não lido',
              mark_not_spam: 'Desmarcar spam' };
  if (['delete', 'mark_spam'].includes(action)) {
    const ok = await customConfirm(`${L[action]} ${ids.length} e-mail(s)?`, { danger: action === 'delete' });
    if (!ok) return;
  }

  const idSet = new Set(ids);
  // Para delete/spam, aguarda confirmação do servidor antes de remover da UI
  if (['delete', 'mark_spam'].includes(action)) {
    try {
      const res = await api('/api/emails/bulk', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ids, folder: state.selectedFolder, account_id: state.selectedAccountId }),
      });
      if (!res.ok) { toast('Erro ao executar ação', 'error'); return; }
      const result = await res.json();
      // Bug real: aqui a lista era limpa na UI mesmo quando o servidor
      // reportava erro (ex.: UID continuou lá depois do move/expunge) —
      // parecia excluído até o próximo reload trazer tudo de volta. Com
      // erro, não confia no que a UI tinha antes: recarrega a lista real
      // em vez de remover otimisticamente.
      if ((result.errors || []).length) {
        await loadEmails();
        refreshFolderCounts();
        toast(`${L[action]} com erro: ${result.count} processado(s), ${result.errors.length} erro(s)`, 'error');
        state.selectedIds.clear();
        return;
      }
      state.emails = state.emails.filter(e => !idSet.has(e.id));
      if (idSet.has(state.selectedEmailId)) { hideEmail(); state.selectedEmailId = null; }
      state.selectedIds.clear();
      renderEmailList(); refreshFolderCounts();
      toast(`${L[action]}: ${result.count} e-mail(s)`, 'success');
    } catch(e) { toast('Erro ao executar ação', 'error'); }
    return;
  }

  // mark_read / mark_unread: otimista, mas desfaz se o servidor rejeitar
  const newRead = action === 'mark_read';
  const prevRead = new Map();
  state.emails.filter(e => idSet.has(e.id)).forEach(e => {
    prevRead.set(e.id, e.is_read);
    e.is_read = newRead;
    _patchEmailItem(e.id, { is_read: newRead });
  });
  state.selectedIds.clear();
  renderEmailList();
  refreshFolderCounts();
  try {
    const res = await api('/api/emails/bulk', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ids, folder: state.selectedFolder, account_id: state.selectedAccountId }),
    });
    if (!res.ok) throw new Error('servidor rejeitou');
    toast(`${L[action]}: ${ids.length} e-mail(s)`, 'success');
  } catch (e) {
    for (const [eid, wasRead] of prevRead) {
      const email = state.emails.find(x => x.id === eid);
      if (email) { email.is_read = wasRead; _patchEmailItem(eid, { is_read: wasRead }); }
    }
    refreshFolderCounts();
    toast('Erro ao atualizar no servidor — desfeito', 'error');
  }
}

let _bulkAllInFlight = false;

async function bulkActionAll(action) {
  if (!state.selectedAccountId) { toast('Selecione uma conta primeiro', 'error'); return; }
  // Trava contra clique duplo — sem isso, dois cliques rápidos disparavam
  // duas ações de pasta inteira em paralelo na mesma pasta (bug real visto
  // em produção: duas threads de "apagar todos" rodando ao mesmo tempo).
  if (_bulkAllInFlight) { toast('Já tem uma ação de pasta inteira em andamento — espera terminar', 'error'); return; }

  const L = { mark_read: 'Marcar todos como lido', delete: 'Excluir todos' };

  // Captura estado no momento do clique — não usa state depois dos awaits
  const accountId = state.selectedAccountId;
  const folders   = state.selectedFolderReals?.length ? [...state.selectedFolderReals] : ['INBOX'];
  const count     = state.emails.length;

  // Confirmação tem que dizer EXATAMENTE conta + pasta — bug real em
  // produção: um clique na pasta/conta errada moveu ~15 mil mensagens do
  // "Todos os e-mails" do Gmail pra Lixeira porque o texto genérico ("na
  // pasta atual?") não dava nenhuma chance de notar o engano antes de
  // confirmar.
  const acc = state.accounts.find(a => a.id === accountId);
  const accLabel = acc ? acc.email : `conta #${accountId}`;
  const folderLabel = folders.join(', ');

  // Fora de Lixeira/Spam, "excluir todos" é bem mais arriscado (Inbox,
  // Enviados, Arquivo, ou uma pasta sem role conhecido como "Todos os
  // e-mails" do Gmail — onde já aconteceu de verdade, duas vezes, um
  // clique acabar indo pra lá por engano enquanto a pessoa testava outra
  // conta). Pra essas, só clicar OK não basta — exige marcar um checkbox
  // de "tenho certeza" (não mais digitar o e-mail da conta num textbox).
  const ROLE_SAFE_FOR_DELETE_ALL = new Set(['trash', 'junk']);
  const counts = (typeof folderCountsData !== 'undefined' && folderCountsData[accountId]) || {};
  const rolesInvolved = folders.map(f => counts[f]?.role || null);
  const isDangerousDelete = action === 'delete' && !rolesInvolved.every(r => ROLE_SAFE_FOR_DELETE_ALL.has(r));

  if (isDangerousDelete) {
    const ok = await customConfirm(
      `"${folderLabel}" não é Lixeira nem Spam — excluir tudo aqui é bem mais arriscado ` +
      `(pode ser Inbox, Enviados, Arquivo, ou "Todos os e-mails" do Gmail).\n\n` +
      `Isso afeta TODAS as mensagens dessa pasta no servidor, da conta ${accLabel}.`,
      { checkboxLabel: `Sim, tenho certeza — excluir tudo em "${folderLabel}" (${accLabel})`,
        danger: true, okLabel: 'Excluir tudo' }
    );
    if (!ok) return;
  } else {
    const ok = await customConfirm(
      `${L[action]} em TODA a pasta "${folderLabel}" da conta ${accLabel}?\n\n` +
      `Isso afeta TODAS as mensagens dessa pasta no servidor (não só as que estão na tela agora).`,
      { danger: action === 'delete' }
    );
    if (!ok) return;
  }

  _bulkAllInFlight = true;
  try {
    // Optimistic: atualiza UI imediatamente
    if (action === 'delete') {
      state.emails = []; hideEmail(); state.selectedEmailId = null; renderEmailList();
    } else if (action === 'mark_read') {
      state.emails.forEach(e => { e.is_read = true; _patchEmailItem(e.id, { is_read: true }); });
    }
    state.selectedIds.clear();
    _updateEmailCountBar();
    toast(`Processando ${count} e-mail(s) em segundo plano...`, 'info');
    // Mostra feedback visível já no clique — sem isso, o toast acima some em
    // poucos segundos e, numa pasta grande, o primeiro sinal do servidor
    // (bulk_progress) só chega depois do 1º lote de 200 UIDs, dando a
    // impressão de que nada está acontecendo.
    if (typeof _showBulkProgress === 'function') {
      _showBulkProgress(`⟳ ${L[action]}: ${folderLabel} — iniciando...`, 'running');
    }

    // "Pasta inteira" roda em background no servidor (pode ser milhares de
    // mensagens — não pode travar a requisição HTTP, senão o navegador vê
    // erro de conexão mesmo quando o servidor termina certinho). O
    // resultado real chega pelo evento bulk_done; o listener precisa estar
    // registrado ANTES de disparar os requests, pra não perder um evento
    // que volte rápido demais.
    const pending = new Set(folders);
    let totalDone = 0, hasError = false;
    // Cada pasta real (ex.: as duas pastas de lixeira mescladas na mesma
    // "Lixeira" da UI) dispara seu próprio bulk_done — guarda por pasta
    // pra não perder de vista qual delas falhou quando tem mais de uma
    // (a barrinha de progresso embaixo só mostra a última mensagem que
    // chegou, e sobrescreve as anteriores).
    const folderErrors = [];

    const waitForCompletion = new Promise(resolve => {
      const handler = d => {
        if (d.account_id !== accountId || d.action !== action || !pending.has(d.folder)) return;
        pending.delete(d.folder);
        totalDone += d.count || 0;
        if (!d.ok || (d.errors || []).length) {
          hasError = true;
          folderErrors.push(`"${d.folder}": ${(d.errors || [])[0] || 'erro desconhecido'}`);
        }
        if (pending.size === 0) { socket.off('bulk_done', handler); resolve(); }
      };
      socket.on('bulk_done', handler);
      // Salvaguarda — nunca espera pra sempre se algo não voltar
      setTimeout(() => { socket.off('bulk_done', handler); resolve(); }, 5 * 60 * 1000);
    });

    for (const folder of folders) {
      try {
        const res = await api('/api/emails/bulk', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action, ids: [], folder, account_id: accountId,
            // O servidor também recusa pasta fora de Lixeira/Spam sem isso
            // (defesa em profundidade — nunca confia só na confirmação do
            // frontend pra uma ação tão destrutiva).
            confirm_dangerous: isDangerousDelete,
          }),
        });
        if (!res.ok) {
          pending.delete(folder); hasError = true;
          const body = await res.json().catch(() => ({}));
          folderErrors.push(`"${folder}": ${body.error || 'requisição rejeitada'}`);
        }
      } catch(e) {
        pending.delete(folder); hasError = true;
        folderErrors.push(`"${folder}": erro de rede`);
      }
    }

    if (pending.size > 0) await waitForCompletion;

    // Recarrega lista e contagens reais
    await loadEmails();
    refreshFolderCounts();

    toast(hasError
      // Nomeia a pasta que falhou — com duas pastas de lixeira mescladas
      // na mesma tela, "concluído com erros" sozinho não dizia qual delas
      // (dava pra pensar que funcionou e só demorou, quando na verdade uma
      // das pastas nunca apagou nada de verdade).
      ? `${L[action]} com erro — ${totalDone} processado(s). ${folderErrors.join(' | ')}`
      : `✓ ${L[action]}: ${totalDone} e-mail(s)`,
      hasError ? 'error' : 'success');
  } finally {
    _bulkAllInFlight = false;
  }
}

// ── Busca IMAP no servidor ────────────────────────────────────────────────────

let searchTimer;
function debounceSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.searchQuery = document.getElementById('search-input').value.trim();
    state.currentPage = 1;
    loadEmails();
  }, 400);
}

async function searchOnServer() {
  if (!state.selectedAccountId || !state.searchQuery) {
    toast('Selecione uma conta e digite um termo', 'error'); return;
  }
  const folders = state.selectedFolderReals || ['INBOX'];
  state.imapSearchActive = true;
  _setImapSearchUI(true);
  for (const folder of folders) {
    await api(`/api/accounts/${state.selectedAccountId}/search-imap`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: state.searchQuery, folder }),
    });
  }
}

function _setImapSearchUI(loading) {
  const btn = document.getElementById('imap-search-btn');
  if (!btn) return;
  btn.disabled = loading;
  btn.textContent = loading ? '⟳' : '🔍 Servidor';
  btn.classList.toggle('spinning', loading);
}

// ── Sync ──────────────────────────────────────────────────────────────────────

async function syncAll() {
  const btn = document.getElementById('sync-all-btn');
  btn.classList.add('spinning');
  // Sync manual — não derruba o IDLE, só pede fetch de novos e-mails
  for (const acc of state.accounts) {
    api(`/api/accounts/${acc.id}/sync`, { method: 'POST' }).catch(() => {});
  }
  // UI recarrega via socket sync_done; fallback após 8s
  setTimeout(() => btn.classList.remove('spinning'), 8000);
}

async function syncCurrent() {
  const btn = document.getElementById('sync-btn');
  btn.classList.add('spinning');
  if (state.selectedAccountId) {
    api(`/api/accounts/${state.selectedAccountId}/sync`, { method: 'POST' }).catch(() => {});
  }
  setTimeout(() => btn.classList.remove('spinning'), 5000);
}

// ── Navegação j/k ─────────────────────────────────────────────────────────────

function _navigateEmail(dir) {
  if (!state.emails.length) return;
  const idx = state.emails.findIndex(e => e.id === state.selectedEmailId);
  let next;
  if (idx === -1) next = dir === 'next' ? 0 : state.emails.length - 1;
  else next = dir === 'next' ? Math.min(idx + 1, state.emails.length - 1) : Math.max(idx - 1, 0);
  const email = state.emails[next];
  openEmail(email.id);
  document.querySelector(`.email-item[data-id="${email.id}"]`)
    ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}