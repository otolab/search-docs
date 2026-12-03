"""Snapshot use never contacts the provider and rejects inconsistent settings."""
import json
import sys
from types import SimpleNamespace

import pytest

from embedding import initialize_openai_provider
from worker import SearchDocsWorker


@pytest.mark.parametrize('provider', ['builtin', 'ollama-compat', 'openai-compatible'])
def test_snapshot_validation_and_adapter_without_network(monkeypatch, provider):
    monkeypatch.setattr(sys, 'argv', ['worker', '--embedding-dimension=2'])
    monkeypatch.setenv('SEARCH_DOCS_EMBEDDING_PROVIDER', provider)
    monkeypatch.setenv('SEARCH_DOCS_EMBEDDING_MODEL', 'model-a')
    monkeypatch.setenv('SEARCH_DOCS_EMBEDDING_OPTIONS', json.dumps({'model': 'model-a', 'apiKey': 'secret'}))
    monkeypatch.setattr('urllib.request.urlopen', lambda *_a, **_kw: pytest.fail('unexpected network'))
    monkeypatch.setattr('urllib.request.build_opener', lambda *_a, **_kw: pytest.fail('unexpected network'))
    url = 'http://127.0.0.1:1234/v1'
    if provider == 'openai-compatible':
        prepared = SimpleNamespace(embedding_url=url, _preflight_identity_only=True)
        initialize_openai_provider(prepared, prepare_only=True)
        identity = prepared._prepared_identity
    else:
        identity = {'provider': 'ollama' if provider == 'ollama-compat' else 'builtin',
                    'model': 'model-a:latest' if provider == 'ollama-compat' else 'model-a',
                    'digest': 'digest-a' if provider == 'ollama-compat' else '', 'dimension': 2}
    worker = SearchDocsWorker.__new__(SearchDocsWorker)
    worker.embedding_url = url
    worker._diagnose_prepared_model = lambda: {'success': True}
    assert worker.preflight_snapshot(identity)['success']
    assert worker._prepared_identity == identity
    assert worker.embedding_model is not None
    for bad in [None, {}, {**identity, 'dimension': True}, {**identity, 'provider': 'other'},
                {**identity, 'model': ''}, {**identity, 'extra': 'secret'}]:
        with pytest.raises(RuntimeError):
            worker.preflight_snapshot(bad)
    if provider != 'builtin':
        with pytest.raises(RuntimeError):
            worker.preflight_snapshot({**identity, 'model': 'different'})
        with pytest.raises(RuntimeError):
            worker.preflight_snapshot({**identity, 'dimension': 3})
    if provider == 'openai-compatible':
        with pytest.raises(RuntimeError):
            worker.preflight_snapshot({**identity, 'digest': 'wrong'})
    if provider == 'ollama-compat':
        with pytest.raises(RuntimeError):
            worker.preflight_snapshot({**identity, 'digest': ''})


def test_missing_prepared_identity_never_falls_back_to_network():
    worker = SearchDocsWorker.__new__(SearchDocsWorker)
    worker._prepared_identity = None
    with pytest.raises(RuntimeError, match='required'):
        worker.init_model(reuse_prepared=True)
    with pytest.raises(RuntimeError, match='required'):
        worker.verify_initialization()
