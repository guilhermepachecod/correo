"""
routes/emails.py
Operações sobre e-mails: listagem (com visões unificadas — Fase 2.9), leitura,
flags, spam, exclusão, envio, ações em massa, mover e threads.

Ações individuais e em massa são servidor-primeiro (Fase 2.6): o banco local
só muda depois que o servidor IMAP confirma. Em erro, devolve 502 e não
mexe no banco — a UI não deve remover o item otimisticamente sem reverter.
"""
import io
import threading
from collections import defaultdict
from flask import Blueprint, request, jsonify, send_file, abort, current_app

from database import db, Account, Email, Attachment, FolderState
from services.sanitize import sanitize_email_html
from services.special_folders import detect_role

bp = Blueprint('emails', __name__)

def _ms():
    from extensions import mail_service
    return mail_service

# Trava contra ação de pasta inteira duplicada na mesma (account_id, folder)
# — defesa em profundidade além da trava no frontend (static/js/emails.js):
# cobre duas abas abertas, um duplo-clique que escapou da trava de lá, ou
# um retry de rede reenviando a mesma requisição. Bug real em produção:
# duas chamadas concorrentes de "apagar todos" na mesma pasta (visto nos
# logs como duas threads "iniciando" pro mesmo acc/folder ao mesmo tempo).
_bulk_whole_folder_lock = threading.Lock()
_bulk_whole_folder_inflight = set()   # {(account_id, folder)}


def _sanitized_dict(email: Email) -> dict:
    d = email.to_dict()
    d['body_html'] = sanitize_email_html(d.get('body_html') or '')
    return d


# ── Listagem ──────────────────────────────────────────────────────────────────

_VIEW_ROLE = {'all': 'inbox', 'inbox': 'inbox', 'unread': 'inbox', 'sent': 'sent', 'trash': 'trash'}


def _apply_view_filter(q, view: str, account_id: int = None):
    """Aplica o filtro de uma visão unificada (Fase 2.9/5.1) a uma query de
    Email. Agrega por folder_state.role, não por nome de pasta — funciona
    com qualquer conta/servidor. Devolve (query, None) ou (None, 'mensagem
    de erro') se a view não existir."""
    if view == 'starred':
        return q.filter(Email.is_starred == True), None  # noqa: E712 — todas as pastas, todas as contas
    if view not in _VIEW_ROLE:
        return None, f'view inválida: {view}'

    folder_q = db.session.query(FolderState.account_id, FolderState.folder) \
                         .filter(FolderState.effective_role_is(_VIEW_ROLE[view]))
    if account_id:
        folder_q = folder_q.filter(FolderState.account_id == account_id)
    by_account = defaultdict(list)
    for acc_id, folder_name in folder_q.all():
        by_account[acc_id].append(folder_name)
    if by_account:
        q = q.filter(db.or_(*[
            db.and_(Email.account_id == aid, Email.folder.in_(folders))
            for aid, folders in by_account.items()
        ]))
    else:
        q = q.filter(db.false())
    if view == 'unread':
        q = q.filter(Email.is_read == False)  # noqa: E712
    return q, None


def _server_total_count(view: str, account_id: int, folder: str):
    """Total real do servidor (FolderState.server_total/server_unread,
    atualizado a cada sync_folder_incremental) pra essa visão/pasta — None
    se nenhuma pasta relevante já sincronizou essa contagem ainda (nesse
    caso quem chama cai pra pag.total, a contagem local). Nunca usado com
    `search` ativo: busca por texto é sempre sobre o que já foi sincronizado
    localmente, o servidor não entra nessa conta."""
    if view == 'starred':
        return None  # estrela é cross-folder — sem total de pasta único
    fs_q = FolderState.query
    if view:
        role = _VIEW_ROLE.get(view)
        if not role:
            return None
        fs_q = fs_q.filter_by(role=role)
        field = 'server_unread' if view == 'unread' else 'server_total'
    else:
        if not folder:
            return None
        fs_q = fs_q.filter_by(folder=folder)
        field = 'server_total'
    if account_id:
        fs_q = fs_q.filter_by(account_id=account_id)
    rows = fs_q.all()
    values = [getattr(r, field) for r in rows]
    if not values or all(v is None for v in values):
        return None
    return sum(v or 0 for v in values)


@bp.get('/api/emails')
def get_emails():
    account_id = request.args.get('account_id', type=int)
    view       = request.args.get('view', '').strip().lower()
    page       = request.args.get('page', 1, type=int)
    per_page   = request.args.get('per_page', 50, type=int)
    search     = request.args.get('search', '').strip()
    thread_id  = request.args.get('thread_id', '').strip()
    folder     = None

    q = Email.query
    if account_id: q = q.filter_by(account_id=account_id)
    if thread_id:  q = q.filter_by(thread_id=thread_id)

    if view:
        q, err = _apply_view_filter(q, view, account_id)
        if err:
            return jsonify({'error': err}), 400
    else:
        folder = request.args.get('folder', 'INBOX')
        if folder:
            q = q.filter_by(folder=folder)

    if search:
        like = f'%{search}%'
        q = q.filter(db.or_(
            Email.subject.ilike(like),
            Email.from_addr.ilike(like),
            Email.body_text.ilike(like),
        ))
    q = q.order_by(Email.date.desc())
    pag = q.paginate(page=page, per_page=per_page, error_out=False)

    # O total mostrado na tela tem que refletir o servidor, não só o que já
    # sincronizamos localmente — numa pasta com milhares de mensagens ainda
    # sincronizando pela primeira vez, pag.total ficaria bem menor que a
    # realidade. A paginação em si (pages/hasMore) continua sobre o que já
    # está sincronizado, que é o único conteúdo que dá pra rolar e mostrar.
    total = pag.total
    if not search:
        server_total = _server_total_count(view, account_id, folder)
        if server_total is not None:
            total = server_total

    return jsonify({
        'emails': [e.to_list_dict() for e in pag.items],
        'total':  total,
        'pages':  pag.pages,
        'page':   page,
    })


@bp.get('/api/views/counts')
def view_counts():
    """Contadores das visões unificadas (Fase 5.1), pra badge na sidebar."""
    result = {}
    for view in ('all', 'unread', 'starred'):
        q, err = _apply_view_filter(Email.query, view)
        result[view] = {'total': q.count() if not err else 0}
    return jsonify(result)


@bp.get('/api/emails/<int:email_id>/source')
def get_email_source(email_id):
    """Fonte bruta da mensagem (headers + corpo) direto do IMAP — ex.: ver
    'Received' pra checar se o servidor de envio está vazando IP real."""
    email  = Email.query.get_or_404(email_id)
    source = _ms().fetch_raw_source(email)
    if source is None:
        return jsonify({'error': 'Não foi possível buscar a fonte da mensagem no servidor'}), 502
    return jsonify({'ok': True, 'source': source})


@bp.get('/api/emails/<int:email_id>')
def get_email(email_id):
    email = Email.query.get_or_404(email_id)
    if not email.body_cached:
        _ms().fetch_full_body(email)  # busca corpo sob demanda (Fase 2.7)
    if not email.is_read:
        email.is_read = True
        db.session.commit()
        # Marcar \Seen no servidor é um roundtrip IMAP de verdade — nunca
        # trave a resposta por isso (era a causa real de abrir mensagem
        # ficar lento depois da conexão compartilhada com o IDLE). O estado
        # local já está correto; o servidor sincroniza em background.
        ms      = _ms()
        app_obj = current_app._get_current_object()

        def run():
            with app_obj.app_context():
                e = Email.query.get(email_id)
                if e:
                    ms.mark_read_on_server(e, e.account)

        threading.Thread(target=run, daemon=True).start()
    return jsonify(_sanitized_dict(email))


# ── Flags ─────────────────────────────────────────────────────────────────────

@bp.post('/api/emails/<int:email_id>/star')
def toggle_star(email_id):
    email    = Email.query.get_or_404(email_id)
    account  = email.account
    starred  = not email.is_starred
    if not _ms().mark_star_on_server(email, starred, account):
        return jsonify({'error': 'Falha ao atualizar no servidor IMAP'}), 502
    email.is_starred = starred
    db.session.commit()
    return jsonify({'starred': email.is_starred})


@bp.post('/api/emails/<int:email_id>/read')
def set_read(email_id):
    email   = Email.query.get_or_404(email_id)
    account = email.account  # carrega antes do commit
    is_read = request.json.get('read', True)
    ok = (_ms().mark_read_on_server(email, account) if is_read
          else _ms().mark_unread_on_server(email, account))
    if not ok:
        return jsonify({'error': 'Falha ao atualizar no servidor IMAP'}), 502
    email.is_read = is_read
    db.session.commit()
    return jsonify({'read': email.is_read})


@bp.post('/api/emails/<int:email_id>/spam')
def set_spam(email_id):
    email        = Email.query.get_or_404(email_id)
    account      = email.account
    mark_as_spam = request.json.get('spam', True)
    result       = _ms().set_spam(email, mark_as_spam, account)
    if not result.get('ok'):
        return jsonify(result), 502
    db.session.refresh(email)
    return jsonify({'ok': True, 'folder': email.folder})


# ── Delete / Move ─────────────────────────────────────────────────────────────

@bp.delete('/api/emails/<int:email_id>')
def delete_email(email_id):
    email   = Email.query.get_or_404(email_id)
    account = email.account  # carrega antes de qualquer delete/commit
    result  = _ms().delete_email(email, account)
    if not result.get('ok'):
        return jsonify(result), 502
    return jsonify(result)


@bp.post('/api/emails/<int:email_id>/move')
def move_email(email_id):
    email  = Email.query.get_or_404(email_id)
    folder = request.json.get('folder')
    if not folder:
        return jsonify({'error': 'folder obrigatório'}), 400
    account = email.account
    result  = _ms().move_email(email, folder, account)
    if not result.get('ok'):
        return jsonify(result), 502
    return jsonify(result)


# ── Send ──────────────────────────────────────────────────────────────────────

@bp.post('/api/emails/send')
def send_email():
    account_id = request.form.get('account_id', type=int)
    if not account_id:
        return jsonify({'error': 'account_id obrigatório'}), 400
    account = Account.query.get_or_404(account_id)
    result  = _ms().send_email(
        account=account,
        to=request.form.get('to', ''),
        cc=request.form.get('cc', ''),
        bcc=request.form.get('bcc', ''),
        subject=request.form.get('subject', ''),
        body=request.form.get('body', ''),
        body_html=request.form.get('body_html', ''),
        reply_to_id=request.form.get('reply_to_id', type=int),
        attachments=request.files.getlist('attachments'),
    )
    return jsonify(result)


# ── Bulk (Fase 2.6 — sempre em lote por conta/pasta, nunca EXPUNGE genérico) ──

BULK_IMAP_BATCH = 200  # UIDs por comando IMAP — evita linha de comando longa
                       # demais pro servidor (ex.: "apagar todos" com milhares
                       # de mensagens na Lixeira travava silenciosamente)


def _chunks(seq, size):
    for i in range(0, len(seq), size):
        yield seq[i:i + size]


def _verify_removed(ms, acc, fldr: str, uids: list) -> None:
    """Confere no servidor que `uids` de fato saíram de `fldr` — ver
    MailService.verify_removed (compartilhado com o delete de um e-mail só)."""
    ms.verify_removed(acc, fldr, uids)


def _process_bulk_groups(ms, groups: dict, action: str, log) -> tuple[int, list]:
    """Roda a ação em cada grupo (account_id, folder) → {uid: Email|None},
    em lotes de BULK_IMAP_BATCH UIDs. Compartilhado pelo caminho síncrono
    (seleção explícita, ids=[...]) e pelo assíncrono (pasta inteira, roda
    em thread — ver bulk_action). Devolve (count, errors)."""
    count, errors = 0, []

    for (acc_id, fldr), by_uid in groups.items():
        if not by_uid:
            continue
        acc = Account.query.get(acc_id)

        try:
            caps = ms._capabilities(acc)
        except Exception as e:
            log.warning(f'bulk {action} capabilities error (acc={acc_id}): {e}')
            errors.append(f'{acc.email}: {e}')
            continue
        has_move, has_uidplus = 'MOVE' in caps, 'UIDPLUS' in caps

        # Bug real: contas (Gmail, por exemplo) podem ter DUAS pastas
        # diferentes marcadas com role=trash (ex.: "Trash" e "[Gmail]/
        # Lixeira") — role_folder(acc, 'trash') devolve só uma, sem
        # garantia de ser a mesma de `fldr`. Excluir de dentro da própria
        # Lixeira (ou do Spam) acabava "movendo" pra uma pasta que já é
        # lixeira/spam, o que não apaga nada de verdade. Se `fldr` já é
        # trash/junk, o destino nunca importa — vai direto pro ramo de
        # exclusão permanente (flag \Deleted + uid_expunge) mais abaixo.
        fldr_state = FolderState.query.filter_by(account_id=acc_id, folder=fldr).first()
        # effective_role: override manual do usuário (Thunderbird-style)
        # sempre vence a detecção automática — ver FolderState.effective_role.
        fldr_role  = (fldr_state.effective_role if fldr_state else None) or detect_role(fldr)
        already_disposed = fldr_role in ('trash', 'junk')

        trash  = ms.role_folder(acc, 'trash') if (action == 'delete' and not already_disposed) else None
        target = (ms.role_folder(acc, 'junk') if action == 'mark_spam'
                  else ms.role_folder(acc, 'inbox') or 'INBOX') if action in ('mark_spam', 'mark_not_spam') else None

        group_total = len(by_uid)
        group_done  = 0

        for batch_uids in _chunks(list(by_uid.keys()), BULK_IMAP_BATCH):
            # by_uid[u] é None pra UID que existe no servidor mas ainda não
            # foi sincronizado localmente (ver ramo "pasta inteira" acima) —
            # o comando IMAP roda sobre todo batch_uids mesmo assim, só o
            # lado do banco (flags/move/delete local) fica restrito a quem
            # tem linha local.
            log.info(f'bulk {action} acc={acc_id} folder={fldr}: processando lote de '
                     f'{len(batch_uids)} UID(s) (has_move={has_move} has_uidplus={has_uidplus})')
            batch_emails = [e for e in (by_uid[u] for u in batch_uids) if e is not None]
            batch_ids    = [e.id for e in batch_emails]
            try:
                if action == 'mark_read':
                    ms._safe_exec(acc, lambda c, _u=batch_uids: (c.select_folder(fldr, readonly=False), c.add_flags(_u, ['\\Seen'])))
                    if batch_ids:
                        Email.query.filter(Email.id.in_(batch_ids)).update({'is_read': True}, synchronize_session=False)
                        db.session.commit()
                    count += len(batch_uids)

                elif action == 'mark_unread':
                    ms._safe_exec(acc, lambda c, _u=batch_uids: (c.select_folder(fldr, readonly=False), c.remove_flags(_u, ['\\Seen'])))
                    if batch_ids:
                        Email.query.filter(Email.id.in_(batch_ids)).update({'is_read': False}, synchronize_session=False)
                        db.session.commit()
                    count += len(batch_uids)

                elif action == 'delete':
                    if trash and fldr != trash:
                        def _op(c, _u=batch_uids, _trash=trash):
                            c.select_folder(fldr, readonly=False)
                            if has_move:
                                c.move(_u, _trash)
                            else:
                                c.copy(_u, _trash)
                                c.add_flags(_u, ['\\Deleted'])
                                if has_uidplus:
                                    c.uid_expunge(_u)
                        ms._safe_exec(acc, _op)
                        _verify_removed(ms, acc, fldr, batch_uids)
                        if batch_ids:
                            Email.query.filter(Email.id.in_(batch_ids)).update({'folder': trash}, synchronize_session=False)
                            db.session.commit()
                        count += len(batch_uids)
                    else:
                        def _op(c, _u=batch_uids):
                            c.select_folder(fldr, readonly=False)
                            c.add_flags(_u, ['\\Deleted'])
                            if has_uidplus:
                                c.uid_expunge(_u)
                        ms._safe_exec(acc, _op)
                        if has_uidplus:
                            _verify_removed(ms, acc, fldr, batch_uids)
                            for e in batch_emails:
                                for att in e.attachments:
                                    att.delete_from_disk()
                            if batch_ids:
                                Email.query.filter(Email.id.in_(batch_ids)).delete(synchronize_session=False)
                                db.session.commit()
                            count += len(batch_uids)
                        # sem UIDPLUS: fica só flagado \Deleted no servidor,
                        # sem remover localmente (nunca EXPUNGE genérico — B7)

                elif action in ('mark_spam', 'mark_not_spam'):
                    if target and fldr != target:
                        def _op(c, _u=batch_uids, _target=target):
                            c.select_folder(fldr, readonly=False)
                            if has_move:
                                c.move(_u, _target)
                            else:
                                c.copy(_u, _target)
                                c.add_flags(_u, ['\\Deleted'])
                                if has_uidplus:
                                    c.uid_expunge(_u)
                        ms._safe_exec(acc, _op)
                        if batch_ids:
                            Email.query.filter(Email.id.in_(batch_ids)).update({'folder': target}, synchronize_session=False)
                            db.session.commit()
                        count += len(batch_uids)

            except Exception as e:
                # Um lote falhando não aborta os outros — com milhares de
                # mensagens, melhor processar o que der do que travar tudo.
                log.warning(f'bulk {action} error (acc={acc_id} folder={fldr} batch={len(batch_uids)}): {e}')
                errors.append(f'{acc.email}/{fldr}: {e}')
                try: db.session.rollback()
                except Exception: pass
            else:
                group_done += len(batch_uids)
                log.info(f'bulk {action} acc={acc_id} folder={fldr}: lote de {len(batch_uids)} UID(s) '
                         f'concluído sem erro (total acumulado {count})')
                # Pedido do usuário: um jeito de ver o andamento na própria
                # tela, sem precisar olhar log — uma pasta grande (milhares
                # de UIDs) podia levar minutos só mandando um toast no início
                # e outro no fim, sem nada visível entre eles.
                ms._emit('bulk_progress', {'account_id': acc_id, 'folder': fldr, 'action': action,
                                           'done': group_done, 'total': group_total})

    return count, errors


@bp.post('/api/emails/bulk')
def bulk_action():
    """Seleção explícita (ids=[...], bounded pelo que está na tela): roda
    na hora e devolve o resultado direto. Pasta inteira (ids=[], ex.
    "apagar todos" numa Lixeira com milhares de mensagens): roda em
    background e avisa pelo Socket.IO (evento bulk_done) — uma ação dessas
    pode levar mais que o timeout do gunicorn/proxy se ficar bloqueando a
    requisição HTTP, e isso fazia a exclusão terminar certinho no servidor
    mas o navegador receber erro de conexão (0 processado, em vermelho)."""
    data       = request.json
    action     = data.get('action')
    ids        = data.get('ids', [])
    folder     = data.get('folder', 'INBOX')
    account_id = data.get('account_id')
    ms         = _ms()
    log        = current_app.logger

    if ids:
        emails = Email.query.filter(Email.id.in_(ids)).all()
        if not emails:
            return jsonify({'ok': True, 'count': 0})
        # Agrupa por (account_id, folder) — mas o comando IMAP em si sai em
        # lotes de BULK_IMAP_BATCH UIDs (ver _chunks), nunca tudo de uma vez
        groups = defaultdict(dict)
        for email in emails:
            if email.uid:
                groups[(email.account_id, email.folder)][email.uid] = email
        count, errors = _process_bulk_groups(ms, groups, action, log)
        return jsonify({'ok': count > 0 or not errors, 'count': count, 'errors': errors})

    # Pasta inteira — os UIDs vêm direto do servidor, não só do que o sync
    # local já alcançou, senão uma pasta grande fazia "apagar todos"
    # parecer concluído mas só afetava as primeiras centenas sincronizadas.
    if not account_id:
        return jsonify({'ok': True, 'count': 0})
    account_obj = Account.query.get_or_404(account_id)

    # Nunca confia só na confirmação do frontend pra isso — incidente real:
    # excluir a pasta inteira fora de Lixeira/Spam (ex.: "Todos os
    # e-mails" do Gmail) já aconteceu por engano. O frontend exige digitar
    # o e-mail da conta nesses casos e manda confirm_dangerous=true só
    # depois disso; sem esse flag, uma pasta sem role trash/junk é recusada
    # aqui também.
    if action == 'delete':
        fs = FolderState.query.filter_by(account_id=account_id, folder=folder).first()
        # Role ainda pode não ter sido gravado em folder_state (conta nova,
        # primeiro sync ainda não rodou) — cai pro mesmo detector por nome
        # usado em refresh_folder_roles, pra não bloquear uma Lixeira óbvia
        # só porque ainda não sincronizou.
        role = (fs.effective_role if fs else None) or detect_role(folder)
        if role not in ('trash', 'junk') and not data.get('confirm_dangerous'):
            log.warning(f'bulk delete pasta inteira recusado: acc={account_id} '
                        f'({account_obj.email}) folder={folder} role={role} sem confirm_dangerous')
            return jsonify({'ok': False, 'error': 'pasta fora de Lixeira/Spam exige confirmação explícita'}), 400

    app_obj = current_app._get_current_object()

    key = (account_id, folder)
    with _bulk_whole_folder_lock:
        if key in _bulk_whole_folder_inflight:
            log.warning(f'bulk {action} acc={account_id} folder={folder}: '
                        f'já tem uma ação rodando nessa pasta, ignorando duplicata')
            return jsonify({'ok': False, 'error': 'já tem uma ação de pasta inteira em andamento nessa pasta'}), 409
        _bulk_whole_folder_inflight.add(key)

    def run():
        try:
            with app_obj.app_context():
                account = Account.query.get(account_id)
                if not account:
                    return
                log.info(f'bulk {action} pasta inteira: iniciando acc={account_id} '
                         f'({account.email}) folder={folder}')
                try:
                    live_uids = ms.list_folder_uids(account, folder)
                except Exception as e:
                    log.warning(f'bulk {action} live UIDs error (acc={account_id} folder={folder}): {e}')
                    ms._emit('bulk_done', {'account_id': account_id, 'folder': folder, 'action': action,
                                           'ok': False, 'count': 0, 'errors': [str(e)]})
                    return
                log.info(f'bulk {action} acc={account_id} folder={folder}: '
                         f'{len(live_uids)} UID(s) no servidor')
                if not live_uids:
                    ms._emit('bulk_done', {'account_id': account_id, 'folder': folder, 'action': action,
                                           'ok': True, 'count': 0, 'errors': []})
                    return
                local_rows = {e.uid: e for e in Email.query.filter_by(account_id=account_id, folder=folder)
                                                           .filter(Email.uid.in_(live_uids)).all()}
                log.info(f'bulk {action} acc={account_id} folder={folder}: '
                         f'{len(local_rows)} já sincronizada(s) localmente')
                groups = {(account_id, folder): {u: local_rows.get(u) for u in live_uids}}
                count, errors = _process_bulk_groups(ms, groups, action, log)
                log.info(f'bulk {action} acc={account_id} folder={folder}: concluído '
                         f'count={count} errors={len(errors)}')
                if errors:
                    log.warning(f'bulk {action} acc={account_id} folder={folder} erros: {errors}')
                # Re-sincroniza a pasta agora, não espera o próximo poll
                # periódico (até 120s depois) — sem isso, FolderState.
                # server_total/server_unread (usados pelo badge e pelo
                # contador da lista) ficavam com o número de antes da
                # exclusão até o próximo ciclo, dando a impressão de que
                # "apagar todos" não tinha feito nada.
                try:
                    ms.sync_folder_incremental(account, folder)
                except Exception as e:
                    log.warning(f'bulk {action} re-sync pós-ação error (acc={account_id} folder={folder}): {e}')
                ms._emit('bulk_done', {'account_id': account_id, 'folder': folder, 'action': action,
                                       'ok': count > 0 or not errors, 'count': count, 'errors': errors})
        finally:
            with _bulk_whole_folder_lock:
                _bulk_whole_folder_inflight.discard(key)

    threading.Thread(target=run, daemon=True).start()
    return jsonify({'ok': True, 'async': True})


# ── Threads ───────────────────────────────────────────────────────────────────

@bp.get('/api/threads/<path:thread_id>')
def get_thread(thread_id):
    account_id = request.args.get('account_id', type=int)
    q = Email.query.filter_by(thread_id=thread_id)
    if account_id:
        q = q.filter_by(account_id=account_id)
    emails = q.order_by(Email.date.asc()).all()
    return jsonify([_sanitized_dict(e) for e in emails])


# ── Attachments ───────────────────────────────────────────────────────────────

@bp.get('/api/attachments/<int:attachment_id>')
def download_attachment(attachment_id):
    att = Attachment.query.get_or_404(attachment_id)
    try:
        data = att.get_data()
    except FileNotFoundError:
        abort(404)
    return send_file(io.BytesIO(data), download_name=att.filename,
                     mimetype=att.content_type, as_attachment=True)


# ── IMAP Search ───────────────────────────────────────────────────────────────

@bp.post('/api/accounts/<int:account_id>/search-imap')
def search_imap(account_id):
    Account.query.get_or_404(account_id)
    data   = request.json
    query  = data.get('query', '').strip()
    folder = data.get('folder', 'INBOX')
    if not query:
        return jsonify({'error': 'query obrigatório'}), 400
    app = current_app._get_current_object()
    def run():
        with app.app_context():
            _ms().search_imap(account_id, folder, query)
    threading.Thread(target=run, daemon=True).start()
    return jsonify({'ok': True})


# ── Manutenção ────────────────────────────────────────────────────────────────

@bp.post('/api/accounts/<int:account_id>/enforce-limit')
def run_enforce_limit(account_id):
    """Poda manual de corpos (Fase 2.7) — mesma função que roda automaticamente
    depois de cada sync incremental. Nome da rota mantido por compatibilidade."""
    Account.query.get_or_404(account_id)
    from services.mail_service import prune_old_bodies
    removed = prune_old_bodies(account_id)
    return jsonify({'ok': True, 'pruned': removed})
