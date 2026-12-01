import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from worker import SearchDocsWorker, _search_section_key


def section(section_id, number, distance, **overrides):
    result = {
        "id": section_id,
        "document_path": "a.md",
        "document_hash": "hash",
        "heading": "Heading",
        "depth": 1,
        "content": "same content",
        "is_dirty": False,
        "token_count": 2,
        "start_line": 1,
        "end_line": 2,
        "section_number": number,
        "_distance": distance,
    }
    result.update(overrides)
    return result


def test_search_key_deduplicates_only_stable_logical_sections():
    first = section("writer-one", [1], 0.1)
    duplicate = section("writer-two", [1], 0.2)
    distinct = section("writer-three", [2], 0.3)
    changed_split = section("writer-four", [1], 0.3, content="different split")
    legacy_one = section("legacy-one", None, 0.1)
    legacy_duplicate = section("legacy-two", None, 0.2)
    legacy_distinct = section("legacy-three", None, 0.3, start_line=3, end_line=4)
    incomplete_one = section("incomplete-one", None, 0.1, start_line=None)
    incomplete_two = section("incomplete-two", None, 0.2, start_line=None)

    assert _search_section_key(first) == _search_section_key(duplicate)
    assert _search_section_key(first) != _search_section_key(distinct)
    assert _search_section_key(first) != _search_section_key(changed_split)
    assert _search_section_key(legacy_one) == _search_section_key(legacy_duplicate)
    assert _search_section_key(legacy_one) != _search_section_key(legacy_distinct)
    assert _search_section_key(incomplete_one) != _search_section_key(incomplete_two)


class FakeQuery:
    def __init__(self, table, bypass):
        self.table = table
        self.bypass = bypass
        self.fetch_limit = None

    def bypass_vector_index(self):
        self.bypass = True
        return self

    def where(self, _filter, prefilter=None):
        assert prefilter is True
        self.table.filters.append((_filter, prefilter))
        return self

    def limit(self, fetch_limit):
        self.fetch_limit = fetch_limit
        return self

    def to_list(self):
        self.table.calls.append((self.fetch_limit, self.bypass))
        rows = self.table.exact if self.bypass else self.table.ann
        return rows[self.fetch_limit]


class FakeTable:
    def __init__(self, ann, exact):
        self.ann = ann
        self.exact = exact
        self.calls = []
        self.filters = []

    def list_indices(self):
        return [SimpleNamespace(columns=["vector"])]

    def search(self, _query_vector):
        return FakeQuery(self, False)


class FakeEmbedding:
    def encode(self, _query, _dimension):
        return [1.0, 0.0, 0.0]


class RecordingLanceQuery:
    def __init__(self, table, query):
        self.table = table
        self.query = query
        self.bypassed = False

    def bypass_vector_index(self):
        self.query = self.query.bypass_vector_index()
        self.bypassed = True
        self.table.bypass_calls += 1
        return self

    def where(self, *args, **kwargs):
        self.query = self.query.where(*args, **kwargs)
        return self

    def limit(self, fetch_limit):
        self.table.calls.append((fetch_limit, self.bypassed))
        self.query = self.query.limit(fetch_limit)
        return self

    def to_list(self):
        return self.query.to_list()


class RecordingLanceTable:
    def __init__(self, table):
        self.table = table
        self.calls = []
        self.bypass_calls = 0

    def list_indices(self):
        return self.table.list_indices()

    def search(self, query_vector):
        return RecordingLanceQuery(self, self.table.search(query_vector))


@pytest.fixture
def worker(tmp_path):
    instance = SearchDocsWorker(str(tmp_path))
    instance.vector_dimension = 3
    instance.embedding_model = FakeEmbedding()
    yield instance
    instance.perf_logger.stop()


def test_search_expands_candidates_and_falls_back_when_ann_underfills(worker):
    ann = {
        3: [
            section("a1", [1], 0.1),
            section("a2", [1], 0.2),
            section("a3", [1], 0.3),
        ],
        6: [
            section("a2", [1], 0.2),
            section("a3", [1], 0.3),
            section("a4", [1], 0.4),
            section("a5", [1], 0.5),
            section("a6", [1], 0.6),
            section("b1", [2], 0.7),
        ],
        12: [
            section("a3", [1], 0.3),
            section("a4", [1], 0.4),
            section("a5", [1], 0.5),
            section("a6", [1], 0.6),
            section("a7", [1], 0.7),
            section("b1", [2], 0.8),
            section("b2", [2], 0.9),
            section("a8", [1], 1.0),
        ],
    }
    exact = {
        12: [
            *[section(f"a{i}", [1], i / 100) for i in range(1, 11)],
            section("b1", [2], 0.2),
            section("c1", [3], 0.3),
        ],
    }
    table = FakeTable(ann, exact)
    worker._sections_table = table

    result = worker.search({"query": "query", "limit": 3})

    assert table.calls == [(3, False), (6, False), (12, False), (12, True)]
    assert result["total"] == 3
    assert [item["section_number"] for item in result["results"]] == [[1], [2], [3]]
    assert [item["score"] for item in result["results"]] == [0.01, 0.2, 0.3]


def test_search_unions_non_nested_ann_rounds_before_ranking(worker):
    ann = {
        3: [
            section("a-old", [1], 0.2),
            section("b-earlier-round-only", [2], 0.4),
            section("a-duplicate", [1], 0.6),
        ],
        6: [
            section("a-best", [1], 0.1),
            section("c", [3], 0.25),
            section("d", [4], 0.5),
            section("e", [5], 0.6),
            section("f", [6], 0.7),
            section("g", [7], 0.8),
        ],
    }
    table = FakeTable(ann, {})
    worker._sections_table = table

    result = worker.search({
        "query": "query",
        "limit": 3,
        "depth": 1,
        "includeCleanOnly": True,
        "includePaths": ["docs/"],
        "excludePaths": ["docs/private"],
    })

    assert table.calls == [(3, False), (6, False)]
    assert table.filters == [(
        "depth <= 1 AND is_dirty = false AND (document_path LIKE 'docs/%') "
        "AND document_path NOT LIKE 'docs/private%'",
        True,
    )] * 2
    assert [item["id"] for item in result["results"]] == [
        "a-best", "c", "b-earlier-round-only",
    ]
    assert [item["score"] for item in result["results"]] == [0.1, 0.25, 0.4]


def test_search_uses_exact_fallback_with_real_vector_index(worker):
    rows = []
    for number in range(1, 5):
        for writer in range(2):
            rows.append({
                "id": f"duplicate-{number}-{writer}",
                "document_path": "docs/matching.md",
                "document_hash": "matching-hash",
                "heading": f"Section {number}",
                "depth": 1,
                "content": f"Content {number}",
                "is_dirty": False,
                "token_count": 2,
                "start_line": number * 2,
                "end_line": number * 2 + 1,
                "section_number": [number],
                "vector": [1.0, number * 0.001, writer * 0.0001],
            })

    # 一つの IVF partition に固定し、index の訓練に十分な行数を用意する。
    # 検索対象 path には4 logical section の重複8行だけを置く。
    for index in range(256):
        rows.append({
            "id": f"other-{index}",
            "document_path": f"other/{index}.md",
            "document_hash": f"other-hash-{index}",
            "heading": "Other",
            "depth": 1,
            "content": "Unfiltered content",
            "is_dirty": False,
            "token_count": 2,
            "start_line": 1,
            "end_line": 2,
            "section_number": [1],
            "vector": [0.0, 1.0, 0.0],
        })

    table = worker.db.create_table("sections", data=rows)
    table.create_index(
        index_type="IVF_FLAT",
        metric="cosine",
        num_partitions=1,
    )
    recording_table = RecordingLanceTable(table)
    worker._sections_table = recording_table

    result = worker.search({
        "query": "query",
        "limit": 5,
        "includePaths": ["docs/"],
    })

    assert any("vector" in index.columns for index in table.list_indices())
    assert recording_table.calls == [
        (5, False),
        (10, False),
        (10, True),
    ]
    assert recording_table.bypass_calls == 1
    assert result["total"] == 4
    assert [item["section_number"] for item in result["results"]] == [
        [1], [2], [3], [4],
    ]
    assert all(item["document_path"] == "docs/matching.md" for item in result["results"])
