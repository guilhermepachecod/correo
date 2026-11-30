"""
Testa refresh_folder_roles e role_folder (Fase 2.3/2.4), sem servidor real —
_safe_exec é substituído por um fake que devolve o formato de
imapclient.list_folders(): lista de (flags, delimiter, name).
"""
from app import app
from database import db, Account, Email, FolderState
from services.mail_service import MailService


def _make_account(email):
    acc = Account(name='t', email=email, imap_host='h', smtp_host='s',
                  username=email, password_enc='x')
    db.session.add(acc)
    db.session.commit()
    return acc


def test_refresh_folder_roles_writes_folder_state(monkeypatch):
    with app.app_context():
        db.session.query(FolderState).delete()
        db.session.query(Account).delete()
        db.session.commit()
        acc = _make_account('folders-test@example.com')

        raw_list = [
            ((b'\\HasNoChildren',), '.', 'INBOX'),
            ((b'\\HasNoChildren', b'\\Trash'), '.', 'INBOX.Trash'),
            ((b'\\HasNoChildren', b'\\Sent'), '.', 'INBOX.Sent'),
            ((b'\\HasNoChildren',), '.', 'INBOX.Projetos'),  # sem SPECIAL-USE nem nome conhecido
        ]

        ms = MailService(socketio=None)
        monkeypatch.setattr(ms, '_safe_exec', lambda account, fn: raw_list)

        result = ms.refresh_folder_roles(acc)
        assert result == {
            'INBOX': 'inbox',
            'INBOX.Trash': 'trash',
            'INBOX.Sent': 'sent',
            'INBOX.Projetos': None,
        }

        rows = {fs.folder: fs.role for fs in
                FolderState.query.filter_by(account_id=acc.id).all()}
        assert rows == result

        # roda de novo (idempotência: atualiza em vez de duplicar)
        result2 = ms.refresh_folder_roles(acc)
        assert result2 == result
        assert FolderState.query.filter_by(account_id=acc.id).count() == 4


class _XlistFakeClient:
    """Fake IMAP com LIST (sem SPECIAL-USE pra 'INBOX.Spam') e XLIST (que
    marca a mesma pasta com \\Spam, do jeito que o Gmail de fato faz)."""
    def __init__(self):
        self.list_calls = []

    def list_folders(self, directory='', pattern='*'):
        return [
            ((b'\\HasNoChildren',), '.', 'INBOX'),
            ((b'\\HasNoChildren',), '.', 'INBOX.Spam'),   # sem SPECIAL-USE
        ]

    def has_capability(self, cap):
        return cap == 'XLIST'

    def xlist_folders(self, directory='', pattern='*'):
        return [
            ((b'\\HasNoChildren', b'\\Inbox'), '.', 'INBOX'),
            ((b'\\HasNoChildren', b'\\Spam'), '.', 'INBOX.Spam'),
        ]


def test_refresh_folder_roles_uses_gmail_xlist_as_fallback(monkeypatch):
    """Bug real: o Gmail nem sempre marca SPECIAL-USE no LIST comum pra
    todas as pastas, mas sempre responde XLIST (extensão proprietária
    depreciada, mas ainda funcional) com as flags certas. Sem usar XLIST
    como segunda fonte (igual ao Thunderbird), uma pasta como o Spam do
    Gmail podia ficar sem role nenhum detectado automaticamente."""
    with app.app_context():
        db.session.query(Email).delete()
        db.session.query(FolderState).delete()
        db.session.query(Account).delete()
        db.session.commit()
        acc = _make_account('xlist-test@example.com')

        client = _XlistFakeClient()
        ms = MailService(socketio=None)
        monkeypatch.setattr(ms, '_safe_exec', lambda account, fn: fn(client))

        result = ms.refresh_folder_roles(acc)
        assert result == {'INBOX': 'inbox', 'INBOX.Spam': 'junk'}


def test_refresh_folder_roles_cleans_up_folder_removed_on_server(monkeypatch):
    """Bug real reportado: um label do Gmail foi apagado do lado do
    servidor, mas o FolderState/Email locais daquela pasta nunca eram
    limpos — o poll periódico ficava tentando sincronizar uma pasta que
    não existe mais pra sempre (erro de sincronização constante), e os
    e-mails cacheados daquela pasta continuavam aparecendo na UI (numa
    visão mesclada por role, inclusive) com dados cada vez mais velhos."""
    with app.app_context():
        db.session.query(Email).delete()
        db.session.query(FolderState).delete()
        db.session.query(Account).delete()
        db.session.commit()
        acc = _make_account('stale-folder@example.com')
        db.session.add(FolderState(account_id=acc.id, folder='INBOX.Removida', role='trash'))
        db.session.add(Email(account_id=acc.id, folder='INBOX.Removida', uid=1,
                             subject='x', from_addr='a@b.com'))
        db.session.commit()

        raw_list = [((b'\\HasNoChildren',), '.', 'INBOX')]  # 'INBOX.Removida' não vem mais
        ms = MailService(socketio=None)
        monkeypatch.setattr(ms, '_safe_exec', lambda account, fn: raw_list)

        result = ms.refresh_folder_roles(acc)

        assert result == {'INBOX': 'inbox'}
        assert FolderState.query.filter_by(account_id=acc.id, folder='INBOX.Removida').first() is None
        assert Email.query.filter_by(account_id=acc.id, folder='INBOX.Removida').first() is None


def test_refresh_folder_roles_returns_empty_on_imap_error(monkeypatch):
    with app.app_context():
        acc = _make_account('folders-error@example.com')
        ms = MailService(socketio=None)

        def _raise(account, fn):
            raise RuntimeError('conexão recusada')
        monkeypatch.setattr(ms, '_safe_exec', _raise)

        assert ms.refresh_folder_roles(acc) == {}


def test_role_folder_uses_folder_state_first(monkeypatch):
    with app.app_context():
        db.session.query(FolderState).delete()
        db.session.query(Account).delete()
        db.session.commit()
        acc = _make_account('role-folder@example.com')
        db.session.add(FolderState(account_id=acc.id, folder='INBOX.Trash', role='trash'))
        db.session.commit()

        ms = MailService(socketio=None)
        assert ms.role_folder(acc, 'trash') == 'INBOX.Trash'


def test_role_folder_falls_back_to_name_keyword(monkeypatch):
    with app.app_context():
        db.session.query(FolderState).delete()
        db.session.query(Account).delete()
        db.session.commit()
        acc = _make_account('role-folder-fallback@example.com')

        ms = MailService(socketio=None)
        monkeypatch.setattr(ms, 'get_folders', lambda account: ['INBOX', 'INBOX.Lixeira'])
        assert ms.role_folder(acc, 'trash') == 'INBOX.Lixeira'
        assert ms.role_folder(acc, 'archive') is None
