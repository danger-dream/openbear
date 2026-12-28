"""Inner apps belong to the local OpenBear instance, not the creating chat."""
from pathlib import Path


def storage_root(db):
    path = Path(db.path).expanduser().resolve()
    return path.parent / (path.stem + '-inner-apps')


def store_for_db(db):
    from .store import Store
    store = getattr(db, '_inner_app_store', None)
    if store is None:
        store = db._inner_app_store = Store(storage_root(db))
    return store
