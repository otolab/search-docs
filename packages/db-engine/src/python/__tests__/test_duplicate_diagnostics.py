"""Duplicate diagnosis uses a pinned LanceDB snapshot and never writes sections."""
import lancedb
import pyarrow as pa
import sys
import subprocess
from pathlib import Path
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from duplicate_diagnostics import diagnose


@pytest.mark.parametrize('kind', ['missing', 'file', 'symlink'])
def test_script_rejects_non_directory_without_creating_or_repairing(tmp_path, kind):
    index = tmp_path / 'index'
    if kind == 'file':
        index.write_text('original')
    elif kind == 'symlink':
        target = tmp_path / 'target'
        target.mkdir()
        index.symlink_to(target, target_is_directory=True)
    result = subprocess.run([sys.executable, str(Path(__file__).resolve().parent.parent / 'duplicate_diagnostics.py'), str(index)], capture_output=True, text=True, check=False)
    assert result.returncode != 0
    assert 'not a regular directory' in result.stderr
    if kind == 'missing':
        assert not index.exists()
    elif kind == 'file':
        assert index.read_text() == 'original'
    else:
        assert index.is_symlink()
        assert list(target.iterdir()) == []


def row(id, parent, number, content='same', path='a.md'):
    return {'id': id, 'document_path': path, 'document_hash': 'hash', 'parent_id': parent,
            'heading': 'heading', 'depth': len(number), 'content': content, 'order': 0,
            'start_line': 1, 'end_line': 2, 'section_number': number}


def test_complete_trees_and_ambiguous_groups(tmp_path):
    db = lancedb.connect(str(tmp_path))
    rows = [row('r1', None, []), row('c1', 'r1', [1]), row('r2', None, []), row('c2', 'r2', [1]),
            row('r3', None, [], 'different', 'b.md'), row('c3', 'missing', [1], path='c.md')]
    table = db.create_table('sections', pa.Table.from_pylist(rows))
    version = table.version
    result = diagnose(db)
    assert result['complete']
    assert result['candidates'] == [{'path': 'a.md', 'rootIds': ['r1', 'r2'], 'rootCount': 2}]
    assert result['ambiguous'] == 1
    assert table.version == version
    assert table.count_rows() == len(rows)


def test_scan_limit_is_incomplete(tmp_path):
    db = lancedb.connect(str(tmp_path))
    db.create_table('sections', pa.Table.from_pylist([row('r1', None, []), row('r2', None, [])]))
    result = diagnose(db, max_rows=1)
    assert not result['complete']
    assert result['candidates'] == []
    assert not diagnose(db, max_bytes=1)['complete']


def test_single_oversized_row_is_incomplete(tmp_path):
    db = lancedb.connect(str(tmp_path))
    db.create_table('sections', pa.Table.from_pylist([row('large', None, [], 'x' * (65 * 1024 * 1024))]))
    result = diagnose(db)
    assert result['rowsRead'] == 1
    assert result['bytesRead'] > 64 * 1024 * 1024
    assert result['complete'] is False
    assert result['candidates'] == []


def test_oversized_batch_is_rejected_before_python_conversion():
    class Batch:
        num_rows = 100
        nbytes = 1000
        def to_pylist(self):
            raise AssertionError('oversized batch must not be converted')
    class Query:
        def select(self, _): return self
        def limit(self, _): return self
        def to_batches(self, batch_size):
            assert batch_size == 1
            return iter([Batch()])
    class Table:
        version = 1
        def checkout(self, _): pass
        def search(self): return Query()
    class DB:
        def open_table(self, _): return Table()
    result = diagnose(DB(), max_bytes=100)
    assert not result['complete']
    assert result['bytesRead'] == 1000


def test_same_headings_with_different_content_and_cycles_are_not_candidates(tmp_path):
    db = lancedb.connect(str(tmp_path))
    rows = [row('r1', None, [], 'one'), row('r2', None, [], 'two'),
            row('cycle1', 'cycle2', [1], path='cycle.md'),
            row('cycle2', 'cycle1', [2], path='cycle.md')]
    db.create_table('sections', pa.Table.from_pylist(rows))
    result = diagnose(db)
    assert result['candidates'] == []
    assert result['ambiguous'] == 1


def test_skip_targets_only_captured_pending_ids(tmp_path):
    from datetime import datetime
    from schemas import get_index_requests_schema
    from worker import SearchDocsWorker
    db = lancedb.connect(str(tmp_path))
    table = db.create_table('index_requests', schema=get_index_requests_schema())
    def request(id, hash, status='pending'):
        return {'id': id, 'document_path': 'a.md', 'document_hash': hash, 'status': status,
                'created_at': datetime.now(), 'started_at': None, 'completed_at': None, 'error': None}
    table.add([request('same', 'a'), request('newer', 'b'), request('late', 'a'), request('already', 'a', 'processing')])
    worker = SearchDocsWorker.__new__(SearchDocsWorker)
    worker._index_requests_table = table
    worker.skip_captured_index_requests({'documentPath': 'a.md', 'ids': ['same', 'already']})
    result = {r['id']: r['status'] for r in table.search().limit(None).to_list()}
    assert result == {'same': 'skipped', 'newer': 'pending', 'late': 'pending', 'already': 'processing'}


def test_concurrent_add_after_checkout_is_not_in_snapshot(tmp_path):
    db = lancedb.connect(str(tmp_path))
    writer = db.create_table('sections', pa.Table.from_pylist([row('r1', None, [])]))
    class TableProxy:
        def __init__(self, table):
            self.table = table
        @property
        def version(self):
            return self.table.version
        def checkout(self, version):
            self.table.checkout(version)
            writer.add(pa.Table.from_pylist([row('r2', None, [])], schema=writer.schema))
        def search(self):
            return self.table.search()
    class DBProxy:
        def open_table(self, name):
            return TableProxy(db.open_table(name))
    result = diagnose(DBProxy())
    assert result['complete'] and result['rowsRead'] == 1
    assert result['candidates'] == []
    assert writer.count_rows() == 2
