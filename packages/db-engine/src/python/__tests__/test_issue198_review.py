"""Issue #198 の identity 競合と復旧案内の回帰テスト。"""
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from worker import SearchDocsWorker


@pytest.mark.parametrize('stored_model', ['model-a', 'model-b'])
def test_identity_create_race_compares_winner(stored_model):
    worker = SearchDocsWorker.__new__(SearchDocsWorker)
    worker.vector_dimension = 2
    worker._storage_was_nonempty = False
    worker.read_only = False
    winner = {'provider': 'builtin', 'model': stored_model, 'digest': '', 'dimension': 2}
    names = iter([[], ['embedding_identity']])
    table = SimpleNamespace(to_arrow=lambda: SimpleNamespace(to_pylist=lambda: [winner]))
    worker.db = SimpleNamespace(
        table_names=lambda: next(names),
        create_table=Mock(side_effect=ValueError('already exists')),
        open_table=Mock(return_value=table),
    )
    if stored_model == 'model-a':
        worker._check_embedding_identity('builtin', 'model-a', '')
    else:
        with pytest.raises(RuntimeError, match='UNKNOWN'):
            worker._check_embedding_identity('builtin', 'model-a', '')
    worker.db.open_table.assert_called_once_with('embedding_identity')


def test_identity_create_error_without_winner_is_not_swallowed():
    worker = SearchDocsWorker.__new__(SearchDocsWorker)
    worker.vector_dimension = 2
    worker._storage_was_nonempty = False
    worker.read_only = False
    worker.db = SimpleNamespace(
        table_names=Mock(return_value=[]),
        create_table=Mock(side_effect=ValueError('create failed')),
        open_table=Mock(),
    )
    with pytest.raises(ValueError, match='create failed'):
        worker._check_embedding_identity('builtin', 'model-a', '')
    worker.db.open_table.assert_not_called()


def test_guide_explains_legacy_identity_missing_and_rebuild():
    guide = (Path(__file__).resolve().parents[5] / 'docs/user-guide.md').read_text()
    paragraph = next(part for part in guide.split('\n\n') if '内容があるのに `embedding_identity` がない場合' in part)
    assert 'UNKNOWN' in paragraph
    assert 'writer を起動せず' in paragraph
    assert 'index recreate --confirm-isolated' in paragraph
