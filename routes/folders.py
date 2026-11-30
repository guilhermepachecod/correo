"""
routes/folders.py
Listagem de pastas IMAP, contagem de e-mails por pasta e sync incremental
avulso de uma pasta (disparado ao abrir ela na UI — Fase 2.5 pendente).
"""
import threading

from flask import Blueprint, request, jsonify, current_app

from database import db, Account, Email, FolderState

bp = Blueprint('folders', __name__)

def _ms():
    from extensions import mail_service
    return mail_service


@bp.get('/api/accounts/<int:account_id>/folders')
def get_folders(account_id):
    """Lista as pastas IMAP da conta com o role detectado (SPECIAL-USE ou
    nome — ver services/special_folders.py). Não consumido pelo frontend
    hoje (static/js/filters.js usa /api/folders/counts, que é local)."""
    account = Account.query.get_or_404(account_id)
    roles = _ms().refresh_folder_roles(account)
    folders = _ms().get_folders(account)
    return jsonify([{'name': f, 'role': roles.get(f)} for f in folders])


@bp.get('/api/folders/counts')
def folder_counts():
    """Contagem por pasta — só lê o banco, nunca toca o IMAP. Inclui toda
    pasta conhecida via folder_state (Fase 2.3), mesmo com 0 e-mails em
    cache, pra pasta não 'desaparecer' da sidebar quando o cache local
    esvazia (ex.: lixeira limpa) — era isso que causava Lixeira
    aparecendo/sumindo a cada sync. Também devolve o role de cada pasta
    (Fase 2.3) — o frontend usa isso pra calcular o badge de 'novas
    mensagens' da conta sem contar Lixeira/Spam/Enviados."""
    account_id = request.args.get('account_id', type=int)
    q = db.session.query(
        Email.folder,
        db.func.count(Email.id).label('total'),
        db.func.sum(db.case((Email.is_read == False, 1), else_=0)).label('unread'),
    )
    if account_id:
        q = q.filter(Email.account_id == account_id)
    q = q.group_by(Email.folder)
    result = {
        row.folder: {'total': row.total, 'unread': int(row.unread or 0),
                     'role': None, 'role_detected': None, 'role_override': None}
        for row in q.all()
    }

    fs_q = FolderState.query
    if account_id:
        fs_q = fs_q.filter_by(account_id=account_id)
    for fs in fs_q.all():
        if fs.folder not in result:
            result[fs.folder] = {'total': 0, 'unread': 0, 'role': None,
                                 'role_detected': None, 'role_override': None}
        # effective_role: a marcação manual do usuário (Thunderbird-style)
        # sempre vence a detecção automática — ver FolderState.effective_role.
        # 'role_detected'/'role_override' separados pra UI poder mostrar que
        # a pasta foi marcada manualmente e oferecer "voltar ao automático".
        result[fs.folder]['role'] = fs.effective_role
        result[fs.folder]['role_detected'] = fs.role
        result[fs.folder]['role_override'] = fs.role_override
        # Prefere a contagem real do servidor (SEARCH ALL/UNSEEN, atualizada
        # a cada sync) sobre a local — numa pasta gigante ainda sincronizando
        # pela primeira vez, a contagem local fica bem menor que a real.
        if fs.server_total is not None:
            result[fs.folder]['total'] = fs.server_total
        if fs.server_unread is not None:
            result[fs.folder]['unread'] = fs.server_unread

    return jsonify(result)


# 'none' é um valor literal (não null) — "forçar sem role" mesmo que a
# detecção automática ache algo, sem precisar marcar a pasta como outro
# role só pra silenciar uma detecção errada.
_VALID_ROLE_OVERRIDES = {'inbox', 'sent', 'trash', 'junk', 'drafts', 'archive', 'none'}


@bp.post('/api/accounts/<int:account_id>/folders/<path:folder>/role')
def set_folder_role(account_id, folder):
    """Marcação manual de role por pasta — igual ao "Usar esta pasta
    para..." do Thunderbird. Sempre vence a detecção automática (SPECIAL-
    USE/XLIST/nome): existe justamente pros casos em que nenhuma delas
    resolve (ou resolve errado) pra essa conta/servidor específico.
    `role: null` (ausente) limpa o override e volta pra detecção
    automática; `role: "none"` força "nenhuma role" explicitamente."""
    Account.query.get_or_404(account_id)
    role = (request.json or {}).get('role')
    if role is not None and role not in _VALID_ROLE_OVERRIDES:
        return jsonify({'error': f'role inválido: {role}'}), 400

    fs = FolderState.query.filter_by(account_id=account_id, folder=folder).first()
    if not fs:
        fs = FolderState(account_id=account_id, folder=folder)
        db.session.add(fs)
    fs.role_override = role
    db.session.commit()
    return jsonify({'ok': True, 'folder': folder, 'role': fs.effective_role})


@bp.post('/api/accounts/<int:account_id>/folders/<path:folder>/sync')
def sync_folder(account_id, folder):
    """Sync incremental avulso de uma pasta — disparado quando o usuário
    abre ela na UI, pra não depender só do ciclo de poll (Fase 2.5)."""
    Account.query.get_or_404(account_id)
    app = current_app._get_current_object()
    ms = _ms()

    def run():
        with app.app_context():
            account = Account.query.get(account_id)
            if not account:
                return
            ms._emit('sync_start', {'account_id': account_id, 'email': account.email})
            try:
                result = ms.sync_folder_incremental(account, folder)
            except Exception as e:
                ms._emit('sync_error', {'account_id': account_id, 'error': str(e)})
                return
            if not result.get('ok'):
                ms._emit('sync_error', {'account_id': account_id, 'error': result.get('error', 'erro desconhecido')})
                return
            ms._emit('sync_done', {
                'account_id': account_id, 'email': account.email,
                'new': result.get('new', 0), 'flag_changes': result.get('flag_changes', 0),
            })

    threading.Thread(target=run, daemon=True).start()
    return jsonify({'ok': True})
