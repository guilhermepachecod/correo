"""
Testa POST /api/accounts/<id>/folders/<folder>/role — marcação manual de
role por pasta, igual ao "Usar esta pasta para..." do Thunderbird. Existe
porque nem SPECIAL-USE nem XLIST nem nome resolvem toda conta (bug real:
um label comum do Gmail, com "trash" no nome mas sem nada de especial,
foi tratado como lixeira de verdade pela detecção automática). O override
manual sempre vence a detecção — ver FolderState.effective_role.
"""
from app import app
from database import db, Account, FolderState


def _login(client):
    with client.session_transaction() as sess:
        sess['authenticated'] = True
        sess['user'] = 'admin'
        sess['csrf'] = 'tok'


def _seed_account():
    db.session.query(FolderState).delete()
    db.session.query(Account).delete()
    db.session.commit()
    acc = Account(name='t', email='override@example.com', imap_host='h', smtp_host='s',
                  username='override@example.com', password_enc='x')
    db.session.add(acc)
    db.session.commit()
    return acc


def test_setting_override_wins_over_detected_role():
    with app.app_context():
        acc = _seed_account()
        db.session.add(FolderState(account_id=acc.id, folder='Projetos/Trash do Cliente', role=None))
        db.session.commit()
        account_id = acc.id

    client = app.test_client()
    _login(client)

    r = client.post(f'/api/accounts/{account_id}/folders/Projetos%2FTrash do Cliente/role',
                    json={'role': 'trash'}, headers={'X-Correo-CSRF': 'tok'})
    assert r.status_code == 200
    assert r.get_json()['role'] == 'trash'

    with app.app_context():
        fs = FolderState.query.filter_by(account_id=account_id, folder='Projetos/Trash do Cliente').first()
        assert fs.role_override == 'trash'
        assert fs.effective_role == 'trash'


def test_none_override_forces_no_role_even_if_detected():
    """Útil pra desfazer uma detecção automática errada sem precisar
    marcar a pasta como outro role qualquer só pra silenciá-la."""
    with app.app_context():
        acc = _seed_account()
        db.session.add(FolderState(account_id=acc.id, folder='INBOX.Trash', role='trash'))
        db.session.commit()
        account_id = acc.id

    client = app.test_client()
    _login(client)

    r = client.post(f'/api/accounts/{account_id}/folders/INBOX.Trash/role',
                    json={'role': 'none'}, headers={'X-Correo-CSRF': 'tok'})
    assert r.status_code == 200
    assert r.get_json()['role'] is None

    with app.app_context():
        fs = FolderState.query.filter_by(account_id=account_id, folder='INBOX.Trash').first()
        assert fs.role == 'trash'          # detecção automática não mudou
        assert fs.effective_role is None   # mas o override força "nenhuma"


def test_clearing_override_falls_back_to_detected_role():
    with app.app_context():
        acc = _seed_account()
        db.session.add(FolderState(account_id=acc.id, folder='INBOX.Trash', role='trash', role_override='none'))
        db.session.commit()
        account_id = acc.id

    client = app.test_client()
    _login(client)

    r = client.post(f'/api/accounts/{account_id}/folders/INBOX.Trash/role',
                    json={'role': None}, headers={'X-Correo-CSRF': 'tok'})
    assert r.status_code == 200
    assert r.get_json()['role'] == 'trash'

    with app.app_context():
        fs = FolderState.query.filter_by(account_id=account_id, folder='INBOX.Trash').first()
        assert fs.role_override is None
        assert fs.effective_role == 'trash'


def test_creates_folder_state_when_missing():
    """Pasta sem FolderState ainda (conta nova, sync nunca rodou) — o
    override tem que funcionar mesmo assim, criando a linha."""
    with app.app_context():
        acc = _seed_account()
        account_id = acc.id

    client = app.test_client()
    _login(client)

    r = client.post(f'/api/accounts/{account_id}/folders/Qualquer/role',
                    json={'role': 'archive'}, headers={'X-Correo-CSRF': 'tok'})
    assert r.status_code == 200

    with app.app_context():
        fs = FolderState.query.filter_by(account_id=account_id, folder='Qualquer').first()
        assert fs is not None
        assert fs.effective_role == 'archive'


def test_invalid_role_is_rejected():
    with app.app_context():
        acc = _seed_account()
        account_id = acc.id

    client = app.test_client()
    _login(client)

    r = client.post(f'/api/accounts/{account_id}/folders/INBOX/role',
                    json={'role': 'nao-existe'}, headers={'X-Correo-CSRF': 'tok'})
    assert r.status_code == 400


def test_folder_counts_exposes_override_separately_from_detected():
    with app.app_context():
        acc = _seed_account()
        db.session.add(FolderState(account_id=acc.id, folder='Projetos/Trash do Cliente',
                                   role=None, role_override='trash'))
        db.session.commit()
        account_id = acc.id

    client = app.test_client()
    _login(client)
    r = client.get(f'/api/folders/counts?account_id={account_id}')
    data = r.get_json()
    assert data['Projetos/Trash do Cliente']['role'] == 'trash'           # effective
    assert data['Projetos/Trash do Cliente']['role_detected'] is None     # automático não achou nada
    assert data['Projetos/Trash do Cliente']['role_override'] == 'trash'  # manual
