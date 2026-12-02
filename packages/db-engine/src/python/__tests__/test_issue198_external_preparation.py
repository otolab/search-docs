"""Provider preparation only: no SearchDocsWorker constructor or database diagnosis."""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from embedding import initialize_openai_provider
from worker import SearchDocsWorker


class Endpoint(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def respond(self, payload):
        if self.server.fail:
            self.send_error(503)
            return
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/health':
            self.respond({'model': 'model-a', 'vectorDimension': 2})
        elif self.path == '/api/tags':
            self.respond({'models': [{'name': 'model-a:latest', 'digest': 'digest-a'}]})
        else:
            self.send_error(404)

    def do_POST(self):
        self.rfile.read(int(self.headers.get('Content-Length', '0')))
        if self.path == '/api/embed':
            self.respond({'embeddings': [[1.0, 2.0]]})
        elif self.path == '/v1/embeddings':
            self.respond({'data': [{'index': 0, 'embedding': [1.0, 2.0]}]})
        else:
            self.send_error(404)


def test_read_only_constructor_rejects_missing_index_without_creating_it(tmp_path, monkeypatch):
    target = tmp_path / 'index'
    monkeypatch.setattr('worker.connect_lancedb', lambda *_args: pytest.fail('DB must not be opened'))
    with pytest.raises(RuntimeError, match='Read-only index is not a regular directory'):
        SearchDocsWorker(str(target), read_only=True)
    assert not target.exists()


def snapshot(directory):
    return sorted((str(p.relative_to(directory)), None if p.is_dir() else p.read_bytes())
                  for p in directory.rglob('*'))


@pytest.mark.parametrize('provider', ['builtin', 'ollama-compat', 'openai-compatible'])
@pytest.mark.parametrize('existing', [False, True])
@pytest.mark.parametrize('fail', [False, True])
def test_workerless_prepare_does_not_touch_disposable_storage(tmp_path, monkeypatch, provider, existing, fail):
    if existing:
        index = tmp_path / 'index'
        users = tmp_path / 'maintenance' / 'users'
        index.mkdir()
        users.mkdir(parents=True)
        (index / 'sentinel').write_text('existing index')
        (users / 'sentinel').write_text('existing registration')
        (tmp_path / 'maintenance' / 'incomplete').mkdir()
    before = snapshot(tmp_path)
    monkeypatch.setattr(sys, 'argv', ['prepare', '--embedding-dimension=2'])
    monkeypatch.setenv('SEARCH_DOCS_EMBEDDING_PROVIDER', provider)
    monkeypatch.setenv('SEARCH_DOCS_EMBEDDING_MODEL', 'model-a')
    monkeypatch.setenv('SEARCH_DOCS_EMBEDDING_OPTIONS', json.dumps({'model': 'model-a'}))
    monkeypatch.setattr('worker.connect_lancedb', lambda *_args: pytest.fail('DB must not be opened'))
    monkeypatch.setattr(SearchDocsWorker, '__init__', lambda *_args, **_kwargs: pytest.fail('worker must not be constructed'))
    server = ThreadingHTTPServer(('127.0.0.1', 0), Endpoint)
    server.fail = fail
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        url = f'http://127.0.0.1:{server.server_port}'
        target = SimpleNamespace(embedding_url=url + ('/v1' if provider == 'openai-compatible' else ''))
        def prepare():
            if provider == 'openai-compatible':
                return initialize_openai_provider(target, prepare_only=True)
            return SearchDocsWorker._init_legacy_model(target, prepare_only=True)
        if fail:
            with pytest.raises(Exception, match='503'):
                prepare()
        else:
            result = prepare()
            assert result['success'] and result['dimension'] == 2
            assert target._prepared_identity['provider'] == ('ollama' if provider == 'ollama-compat' else provider)
            assert target._prepared_identity['dimension'] == 2
        assert snapshot(tmp_path) == before
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
