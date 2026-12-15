// ═══ Search & Smart Albums Module (R1 CLIP Semantic Search) ═══

function filterAndSortClipResults(results, threshold) {
  if (!Array.isArray(results) || typeof threshold !== 'number') return [];
  return results
    .filter(item => typeof item.score === 'number' && item.score >= threshold && !isNaN(item.score))
    .sort((a, b) => b.score - a.score);
}

const Search = (() => {
  let isSemanticSearchActive = false;
  let aiSearchMode = false;
  let lastSearchResults = [];
  let searchRequestId = 0;

  function syncAiModeUi() {
    if (typeof document === 'undefined') return;
    const btn = document.getElementById('btn-ai-search-mode');
    if (btn) {
      btn.classList.toggle('active', aiSearchMode || isSemanticSearchActive);
      btn.setAttribute('aria-pressed', String(aiSearchMode || isSemanticSearchActive));
    }
    const searchInput = document.getElementById('search-input');
    if (searchInput) {
      searchInput.placeholder = aiSearchMode
        ? 'AI-поиск (CLIP): опишите сцену и нажмите Enter...'
        : 'Поиск по имени, тегу, камере...';
    }
  }

  function setAiMode(enabled) {
    aiSearchMode = Boolean(enabled);
    syncAiModeUi();
    const searchInput = typeof document !== 'undefined' ? document.getElementById('search-input') : null;
    const query = searchInput ? searchInput.value.trim() : '';
    if (aiSearchMode && query.length > 0) {
      runSemanticSearch(query);
    } else if (!aiSearchMode && isSemanticSearchActive) {
      clearSemanticSearch();
    } else if (typeof Gallery !== 'undefined' && typeof Gallery.applyFilters === 'function') {
      Gallery.applyFilters();
    }
    return aiSearchMode;
  }

  function toggleAiMode() {
    return setAiMode(!aiSearchMode);
  }

  function init() {
    const searchInput = document.getElementById('search-input');
    const aiBtn = document.getElementById('btn-ai-search-mode');

    if (aiBtn) {
      aiBtn.addEventListener('click', () => {
        toggleAiMode();
        if (aiSearchMode && searchInput) {
          searchInput.focus();
        }
      });
    }

    if (searchInput) {
      searchInput.addEventListener('input', () => {
        if (isSemanticSearchActive) {
          clearSemanticSearch();
        }
      });

      searchInput.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter') {
          const query = searchInput.value.trim();
          if (query.length > 0) {
            e.preventDefault();
            await runSemanticSearch(query);
          } else if (isSemanticSearchActive) {
            clearSemanticSearch();
          }
        }
      });
    }

    syncAiModeUi();
  }

  function isSemanticQuery(query) {
    return typeof query === 'string' && query.trim().length > 0;
  }

  function clearSemanticSearch() {
    ++searchRequestId;
    isSemanticSearchActive = false;
    lastSearchResults = [];
    syncAiModeUi();
    if (typeof Gallery !== 'undefined' && typeof Gallery.clearSemanticSearch === 'function') {
      Gallery.clearSemanticSearch();
    }
  }

  async function runSemanticSearch(query, limit = 100) {
    if (!query || typeof query !== 'string' || query.trim() === '') {
      clearSemanticSearch();
      return [];
    }

    const reqId = ++searchRequestId;
    try {
      if (typeof window !== 'undefined' && window.API && typeof window.API.searchClipSemantic === 'function') {
        const rawResults = await window.API.searchClipSemantic(query.trim(), limit);
        if (reqId !== searchRequestId) return [];

        const filtered = filterAndSortClipResults(rawResults, 0.1);
        lastSearchResults = filtered;
        isSemanticSearchActive = true;
        syncAiModeUi();

        if (typeof Gallery !== 'undefined' && typeof Gallery.setSemanticSearchResults === 'function') {
          Gallery.setSemanticSearchResults(filtered);
        }
        return filtered;
      }
    } catch (err) {
      if (reqId !== searchRequestId) return [];
      if (typeof Logger !== 'undefined') {
        Logger.error('Search', `Semantic search error for query "${query}"`, err);
      }
      if (typeof Utils !== 'undefined' && typeof Utils.toast === 'function') {
        Utils.toast(`Ошибка семантического поиска: ${err?.message || err}`, 'error');
      }
    }
    return [];
  }

  return {
    init,
    filterAndSortClipResults,
    runSemanticSearch,
    clearSemanticSearch,
    isSemanticQuery,
    setAiMode,
    toggleAiMode,
    isAiModeEnabled: () => aiSearchMode,
    get isSemanticSearchActive() { return isSemanticSearchActive; },
    get lastSearchResults() { return lastSearchResults; }
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { filterAndSortClipResults, Search };
}

if (typeof window !== 'undefined') {
  window.filterAndSortClipResults = filterAndSortClipResults;
  window.Search = Search;
}
