(function () {
    'use strict';

    var PLUGIN_ID = 'lampa_scrob_plugin';
    var SETTINGS_ID = 'lampa_scrob_settings';
    var HISTORY_ID = 'lampa_scrob_history';
    var SERVER_KEY = 'lampa_scrob_server';
    var API_KEY = 'lampa_scrob_api_key';
    var DEFAULT_SERVER = '';
    var styleId = 'lampa-scrob-plugin-style';
    var requestNumber = 0;
    var activePlayback = null;
    var playerReadyBound = false;
    var playerEndedBound = false;
    var timelineUpdateBound = false;
    var activityHooksBound = false;
    var scrobUiHooksBound = false;
    var cardObserver = null;
    var ratingSyncRunning = false;
    var ratingSyncStarted = false;
    var ratingSyncRetryAt = 0;
    var ratingSettingsTimer = 0;
    var ratingIndex = Object.create(null);
    var seriesRatingRequests = Object.create(null);
    var seriesRatingRetryAt = Object.create(null);
    var currentFullCard = null;
    var currentFullBody = null;
    var ratingPlugin = null;
    var recentCards = {};
    var timelineProgress = {};
    var recentScrobs = {};
    var historyOptions = { type: 'all', order: 'newest' };

    if (window.lampaScrobStandaloneLoaded) return;

    function setting(name, fallback) {
        var value = Lampa.Storage.field(name);
        return value == null || value === 'undefined' ? fallback : String(value);
    }

    function serverUrl() {
        return setting(SERVER_KEY, DEFAULT_SERVER).trim().replace(/\/+$/, '');
    }

    function apiKey() {
        return setting(API_KEY, '').trim();
    }

    function configured() {
        return !!(serverUrl() && apiKey());
    }

    function apiUrl(path) {
        return serverUrl() + '/api/proxy/' + String(path || '').replace(/^\/+/, '');
    }

    function parseJson(value) {
        if (typeof value !== 'string') return value;
        try { return JSON.parse(value); } catch (e) { return value; }
    }

    /** Use Lampa's existing Android HTTP bridge so the plugin needs no APK patch or CORS change. */
    function request(url, method, headers, body, callback) {
        var data = {
            url: url,
            method: method || 'GET',
            headers: headers || {},
            timeout: 15000
        };
        if (body != null) {
            data.post_data = typeof body === 'string' ? body : JSON.stringify(body);
            data.contentType = 'application/json';
        }

        if (Lampa.Android && typeof Lampa.Android.httpReq === 'function') {
            Lampa.Android.httpReq(data, {
                complite: function (response) { callback(null, parseJson(response)); },
                error: function (error) { callback(error || { message: 'request failed' }); }
            });
            return;
        }

        if (!window.fetch) {
            callback({ message: 'HTTP requests are unavailable in this Lampa client' });
            return;
        }

        var options = { method: data.method, headers: data.headers };
        if (data.post_data != null) options.body = data.post_data;
        window.fetch(data.url, options).then(function (response) {
            return response.text().then(function (text) {
                var parsed = parseJson(text);
                if (!response.ok) callback({ status: response.status, message: 'HTTP ' + response.status, body: parsed });
                else callback(null, parsed);
            });
        }).catch(function (error) {
            callback({ message: error && error.message || 'network error' });
        });
    }

    function historyRequest(page, callback) {
        if (!configured()) {
            callback({ error: 'not_configured' });
            return;
        }
        request(
            apiUrl('history?page=' + Math.max(1, page) + '&page_size=100'),
            'GET',
            { 'X-Api-Key': apiKey() },
            null,
            function (error, data) {
                if (error) callback({ error: 'request_failed', status: error.status || 0, message: error.message || '' });
                else {
                    var result = data && typeof data === 'object' ? data : { error: 'invalid_response' };
                    if (!result.error && Array.isArray(result.results)) ingestHistory(result.results);
                    callback(result);
                }
            }
        );
    }

    function mediaType(card) {
        if (!card) return 'movie';
        var type = String(card.media_type || card.type || '').toLowerCase();
        if (type === 'episode') return 'episode';
        if (type === 'tv' || type === 'series' || card.name || card.original_name || card.first_air_date) return 'tv';
        return 'movie';
    }

    function ratingKey(type, id, season, episode) {
        if (!id) return '';
        var key = String(type || 'movie') + ':' + String(id);
        if (type === 'episode') key += ':' + String(season == null ? '' : season) + ':' + String(episode == null ? '' : episode);
        return key;
    }

    function cardTmdbId(card) {
        if (!card) return '';
        var id = card.tmdb_id || (card.source === 'tmdb' ? card.id : '');
        return /^\d+$/.test(String(id || '')) ? String(id) : '';
    }

    function cardSeriesTmdbId(card) {
        if (!card) return '';
        var type = String(card.media_type || card.type || '').toLowerCase();
        var id = card.show_tmdb_id || card.series_tmdb_id || card.show_id || card.series_id;
        if (!id && type !== 'episode') id = card.tmdb_id || (card.source === 'tmdb' ? card.id : '');
        return /^\d+$/.test(String(id || '')) ? String(id) : '';
    }

    function ingestHistory(events) {
        (events || []).forEach(function (event) {
            var media = event && event.media || {};
            var type = String(media.type || '').toLowerCase();
            var id = type === 'episode' ? (media.show_tmdb_id || media.tmdb_id) : media.tmdb_id;
            if (!id) return;
            var normalizedType = type === 'series' ? 'tv' : type;
            var key = ratingKey(normalizedType, id, media.season_number, media.episode_number);
            if (!key) return;
            var entry = ratingIndex[key] || {};
            entry.watched = true;
            entry.watchedAt = event.watched_at || media.last_watched_at || entry.watchedAt || '';
            var rating = Number(media.user_rating);
            if (isFinite(rating) && rating > 0) entry.rating = rating;
            ratingIndex[key] = entry;
            if (type === 'episode') {
                var showId = media.show_tmdb_id || media.tmdb_id;
                if (showId) {
                    var showKey = ratingKey('tv', showId);
                    var showEntry = ratingIndex[showKey] || {};
                    showEntry.watched = true;
                    showEntry.watchedAt = entry.watchedAt;
                    ratingIndex[showKey] = showEntry;
                }
            }
        });
        refreshVisibleRatings();
    }

    function refreshRatingIndex() {
        if (!configured() || ratingSyncRunning || (ratingSyncStarted && Date.now() < ratingSyncRetryAt)) return;
        ratingSyncRunning = true;
        ratingSyncStarted = true;
        function load(page, total) {
            historyRequest(page, function (data) {
                if (data && !data.error) {
                    total = Math.min(1000, Math.max(total || 1, Number(data.total_pages || 1)));
                    if (page < total) {
                        setTimeout(function () { load(page + 1, total); }, 150);
                        return;
                    }
                    ratingSyncRunning = false;
                    ratingSyncRetryAt = Date.now() + 10 * 60 * 1000;
                } else {
                    ratingSyncRunning = false;
                    ratingSyncRetryAt = Date.now() + 60 * 1000;
                }
            });
        }
        load(1, 1);
    }

    function loadSeriesRating(card) {
        if (!configured() || !card) return;
        var id = cardSeriesTmdbId(card);
        if (!id) return;
        var key = ratingKey('series', id);
        var entry = ratingIndex[key];
        if (entry && entry.ratingLoaded) return;
        if (seriesRatingRequests[key] || Date.now() < (seriesRatingRetryAt[key] || 0)) return;
        seriesRatingRequests[key] = true;
        request(
            apiUrl('shows/' + encodeURIComponent(id)),
            'GET',
            { 'X-Api-Key': apiKey() },
            null,
            function (error, data) {
                delete seriesRatingRequests[key];
                if (error || !data || data.error || data.detail) {
                    seriesRatingRetryAt[key] = Date.now() + 60 * 1000;
                    return;
                }
                var ratingEntry = ratingIndex[key] || {};
                var rating = Number(data.user_rating);
                if (data.user_rating != null && isFinite(rating) && rating > 0) ratingEntry.rating = rating;
                else delete ratingEntry.rating;
                ratingEntry.ratingLoaded = true;
                ratingIndex[key] = ratingEntry;
                refreshVisibleRatings();
            }
        );
    }

    function ratingFor(card) {
        if (!card) return null;
        var type = mediaType(card);
        var id = type === 'tv' || type === 'episode' ? cardSeriesTmdbId(card) : cardTmdbId(card);
        if ((type === 'tv' || type === 'episode') && id) {
            var seriesEntry = ratingIndex[ratingKey('series', id)];
            if (seriesEntry && seriesEntry.rating != null) return Number(seriesEntry.rating);
            if (type === 'tv') {
                var directSeries = Number(card.user_rating);
                if (isFinite(directSeries) && directSeries > 0) return directSeries;
            }
            loadSeriesRating(card);
            return null;
        }
        var direct = Number(card.user_rating);
        if (isFinite(direct) && direct > 0) return direct;
        if (!id) return null;
        var key = ratingKey(type, id, card.season_number, card.episode_number);
        var entry = ratingIndex[key];
        if (!entry && type === 'episode') entry = ratingIndex[ratingKey('episode', id, card.season_number, card.episode_number)];
        return entry && entry.rating != null ? Number(entry.rating) : null;
    }

    function watchedFor(card) {
        if (!card) return false;
        if (card.scrob_watched_at) return true;
        var id = cardTmdbId(card);
        if (!id) return false;
        var type = mediaType(card);
        var entry = ratingIndex[ratingKey(type, id, card.season_number, card.episode_number)];
        if (!entry && type !== 'episode' && card.season_number != null && card.episode_number != null) {
            entry = ratingIndex[ratingKey('episode', id, card.season_number, card.episode_number)];
        }
        return !!(entry && entry.watched);
    }

    function eyeIcon() {
        return '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 5c-5.2 0-9.5 3.2-11 7 1.5 3.8 5.8 7 11 7s9.5-3.2 11-7c-1.5-3.8-5.8-7-11-7zm0 12a5 5 0 1 1 0-10 5 5 0 0 1 0 10zm0-2.2a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6z"/></svg>';
    }

    function ratingBadge(rating, watched, full) {
        if (!(isFinite(Number(rating)) && Number(rating) > 0) && !watched) return null;
        var badge = document.createElement('div');
        badge.className = 'lampa-scrob-rating' + (full ? ' lampa-scrob-full-rating' : '');
        badge.title = rating != null && isFinite(Number(rating)) && Number(rating) > 0
            ? 'Ваша оценка в Scrob'
            : 'Просмотрено в Scrob';
        var icon = document.createElement('span');
        icon.className = 'lampa-scrob-rating__icon';
        icon.innerHTML = eyeIcon();
        badge.appendChild(icon);
        if (isFinite(Number(rating)) && Number(rating) > 0) {
            var value = document.createElement('span');
            value.className = 'lampa-scrob-rating__value';
            value.textContent = String(Math.round(Number(rating) * 10) / 10).replace(/\.0$/, '') + '/10';
            badge.appendChild(value);
        }
        return badge;
    }

    function cardDataFor(element) {
        return element && (element.card_data || element.cardData || element.data || element._data) || null;
    }

    function decorateCardElement(element, suppliedCard) {
        if (!element || !element.querySelector) return;
        var card = suppliedCard || cardDataFor(element);
        if (!card || !cardTmdbId(card)) return;
        var view = element.matches && element.matches('.card__view') ? element : element.querySelector('.card__view');
        if (!view) return;
        var old = view.querySelector('.lampa-scrob-rating');
        if (old) old.remove();
        var badge = ratingBadge(ratingFor(card), watchedFor(card), false);
        if (badge) view.appendChild(badge);
    }

    function decorateCardsWithin(root) {
        if (!root || !root.querySelectorAll) return;
        if (root.matches && root.matches('.card')) decorateCardElement(root);
        Array.prototype.forEach.call(root.querySelectorAll('.card'), function (card) { decorateCardElement(card); });
    }

    function refreshVisibleRatings() {
        if (!document || !document.querySelectorAll) return;
        Array.prototype.forEach.call(document.querySelectorAll('.card'), function (card) { decorateCardElement(card); });
        var focused = document.querySelector('.card.focus');
        if (focused) setRatingActionName(cardDataFor(focused));
        decorateFullRating();
    }

    function observeCards() {
        if (!document.body || cardObserver || !window.MutationObserver) return;
        decorateCardsWithin(document.body);
        cardObserver = new MutationObserver(function (mutations) {
            mutations.forEach(function (mutation) {
                Array.prototype.forEach.call(mutation.addedNodes || [], function (node) {
                    if (node.nodeType === 1) decorateCardsWithin(node);
                });
            });
        });
        cardObserver.observe(document.body, { childList: true, subtree: true });
        document.addEventListener('update', function (event) {
            var card = event.target && event.target.closest ? event.target.closest('.card') : null;
            if (card) decorateCardElement(card);
        }, true);
        document.addEventListener('visible', function (event) {
            var card = event.target && event.target.closest ? event.target.closest('.card') : null;
            if (card) decorateCardElement(card);
        }, true);
        if (window.$) $(document).on('hover:focus.scrob-rating', '.card', function () {
            decorateCardElement(this);
            setRatingActionName(cardDataFor(this));
        });
    }

    function fullCardFromEvent(event) {
        if (!event) return null;
        var candidates = [event.card, event.movie, event.data, event.props, event.object];
        for (var i = 0; i < candidates.length; i++) {
            var candidate = candidates[i];
            if (candidate && candidate.card) candidate = candidate.card;
            if (candidate && typeof candidate === 'object' && (candidate.id || candidate.tmdb_id)) return candidate;
        }
        return null;
    }

    function fullBodyFromEvent(event) {
        if (!event || !event.body) return null;
        if (event.body.nodeType) return event.body;
        if (event.body[0] && event.body[0].nodeType) return event.body[0];
        return null;
    }

    function decorateFullRating() {
        if (!currentFullBody || !currentFullCard) return;
        var body = currentFullBody;
        var old = body.querySelector('.lampa-scrob-full-rating');
        if (old) old.remove();
        var badge = ratingBadge(ratingFor(currentFullCard), watchedFor(currentFullCard), true);
        if (!badge) return;
        var tmdb = body.querySelector('.rate--tmdb');
        if (tmdb && tmdb.parentNode) tmdb.parentNode.insertBefore(badge, tmdb.nextSibling);
        else {
            var target = body.querySelector('.full-start-new__head, .full-start__rate, .full-start-new__rate');
            if (target) target.appendChild(badge);
        }
    }

    function updateCachedRating(card, rating) {
        if (!card) return;
        card.user_rating = Number(rating);
        var type = mediaType(card);
        var id = type === 'tv' || type === 'episode' ? cardSeriesTmdbId(card) : cardTmdbId(card);
        if (type === 'tv' || type === 'episode') type = 'series';
        if (id) {
            var key = ratingKey(type, id, card.season_number, card.episode_number);
            var entry = ratingIndex[key] || {};
            entry.rating = Number(rating);
            if (type === 'series') entry.ratingLoaded = true;
            ratingIndex[key] = entry;
        }
        refreshVisibleRatings();
    }

    function updateCachedWatched(card, season, episode) {
        if (!card) return;
        var watchedAt = new Date().toISOString();
        card.scrob_watched_at = watchedAt;
        var id = cardTmdbId(card);
        if (id) {
            var rating = ratingFor(card);
            var isSeries = mediaType(card) === 'tv' || mediaType(card) === 'episode';
            var seasonNumber = Number(season);
            var episodeNumber = Number(episode);

            function setWatched(key) {
                if (!key) return;
                var entry = ratingIndex[key] || {};
                entry.watched = true;
                entry.watchedAt = watchedAt;
                if (isFinite(Number(rating)) && Number(rating) > 0) entry.rating = Number(rating);
                ratingIndex[key] = entry;
            }

            if (isSeries && isFinite(seasonNumber) && seasonNumber >= 0 && isFinite(episodeNumber) && episodeNumber >= 0) {
                setWatched(ratingKey('episode', id, seasonNumber, episodeNumber));
                setWatched(ratingKey('tv', id));
            } else {
                setWatched(ratingKey('movie', id));
            }
        }
        refreshVisibleRatings();
    }

    function saveRating(card, rating, callback) {
        if (!configured()) {
            callback({ error: 'not_configured' });
            return;
        }

        var type = mediaType(card);
        var isSeries = type === 'tv' || type === 'episode';
        var tmdbId = isSeries ? cardSeriesTmdbId(card) : cardTmdbId(card);
        var imdbId = card.imdb_id || (card.source === 'imdb' ? card.id : '');
        var year = parseInt((card.release_date || card.first_air_date || card.release_year || '').toString().slice(0, 4), 10);
        var payload = {
            tmdb_id: /^\d+$/.test(String(tmdbId || '')) ? String(tmdbId) : undefined,
            imdb_id: imdbId || undefined,
            title: isSeries
                ? (card.showtitle || card.name || card.original_name || card.title || card.original_title || '')
                : (card.title || card.name || card.original_title || card.original_name || ''),
            year: isNaN(year) ? undefined : year,
            media_type: isSeries ? 'series' : 'movie',
            rating: rating
        };

        request(
            apiUrl('webhooks/kodi/rating?api_key=' + encodeURIComponent(apiKey())),
            'POST',
            { 'Content-Type': 'application/json' },
            payload,
            function (error, result) {
                callback(error || (result && result.error ? result : null), result);
            }
        );
    }

    function markWatched(card, title, season, episode, callback, force) {
        callback = typeof callback === 'function' ? callback : function () {};
        if (!configured()) {
            callback({ error: 'not_configured' });
            return;
        }
        if (!card) {
            callback({ error: 'missing_card' });
            return;
        }
        var isSeries = mediaType(card) === 'tv' || mediaType(card) === 'episode' || card.type === 'series' || !!card.name || !!card.original_name;
        var seasonNumber = Number(season);
        var episodeNumber = Number(episode);
        if (isSeries && (!isFinite(seasonNumber) || seasonNumber < 0 || !isFinite(episodeNumber) || episodeNumber < 0)) {
            callback({ error: 'episode_required' });
            return;
        }

        var tmdbId = (card.tmdb_id || (card.source === 'tmdb' ? card.id : ''));
        var watchedTitle = title || card.title || card.name || '';
        if (isSeries && !watchedTitle) watchedTitle = String(seasonNumber) + 'x' + String(episodeNumber);
        if (!watchedTitle) {
            callback({ error: 'missing_title' });
            return;
        }

        var contentKey = String(card.tmdb_id || card.id || watchedTitle) + (isSeries ? ':' + seasonNumber + ':' + episodeNumber : '');
        var lastSent = recentScrobs[contentKey] || 0;
        if (!force && Date.now() - lastSent < 5 * 60 * 1000) {
            callback(null, { deduplicated: true });
            return;
        }
        var sentAt = Date.now();
        recentScrobs[contentKey] = sentAt;

        var uniqueIds = {};
        if (!isSeries && /^\d+$/.test(String(tmdbId || ''))) uniqueIds.tmdb = String(tmdbId);
        if (card.imdb_id) uniqueIds.imdb = card.imdb_id;

        var item = {
            type: isSeries ? 'episode' : 'movie',
            title: watchedTitle,
            label: watchedTitle,
            year: parseInt((card.release_year || card.release_date || card.first_air_date || '').toString().slice(0, 4), 10),
            uniqueid: uniqueIds
        };
        if (!isFinite(item.year)) delete item.year;
        if (isSeries) {
            item.showtitle = card.name || card.title || card.original_name || '';
            item.season = seasonNumber;
            item.episode = episodeNumber;
        }

        var startedPlayerState = {
            time: { hours: 0, minutes: 0, seconds: 0 },
            totaltime: { hours: 0, minutes: 1, seconds: 40 }
        };
        var completedPlayerState = {
            time: { hours: 0, minutes: 1, seconds: 40 },
            totaltime: { hours: 0, minutes: 1, seconds: 40 }
        };
        var startedPayload = { method: 'Player.OnPlay', item: item, player: startedPlayerState };
        var completedPayload = {
            method: 'Player.OnStop',
            item: item,
            player: completedPlayerState,
            params: { data: { end: true } }
        };

        request(
            apiUrl('webhooks/kodi?api_key=' + encodeURIComponent(apiKey())),
            'POST',
            { 'Content-Type': 'application/json' },
            startedPayload,
            function (error, result) {
                var startFailure = error || (result && (result.error || result.detail) ? result : null);
                if (startFailure) {
                    if (recentScrobs[contentKey] === sentAt) delete recentScrobs[contentKey];
                    callback(startFailure, result);
                    return;
                }

                request(
                    apiUrl('webhooks/kodi?api_key=' + encodeURIComponent(apiKey())),
                    'POST',
                    { 'Content-Type': 'application/json' },
                    completedPayload,
                    function (stopError, stopResult) {
                        var failure = stopError || (stopResult && (stopResult.error || stopResult.detail) ? stopResult : null);
                        if (failure) {
                            if (recentScrobs[contentKey] === sentAt) delete recentScrobs[contentKey];
                        } else {
                            updateCachedWatched(card, seasonNumber, episodeNumber);
                        }
                        callback(failure, stopResult);
                    }
                );
            }
        );
    }

    function installSettings() {
        if (!Lampa.SettingsApi) return;
        if (!Lampa.SettingsApi.getComponent || !Lampa.SettingsApi.getComponent(SETTINGS_ID)) {
            Lampa.SettingsApi.addComponent({
                component: SETTINGS_ID,
                name: 'Scrob',
                icon: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2l2.9 6.1 6.7.9-4.9 4.7 1.2 6.7L12 17.2l-5.9 3.2 1.1-6.7-4.9-4.7 6.8-.9z"/></svg>'
            });
        }

        Lampa.SettingsApi.addParam({
            component: SETTINGS_ID,
            param: { name: SERVER_KEY, type: 'input', values: '', placeholder: 'http://адрес-сервера:7330', default: DEFAULT_SERVER },
            field: { name: 'Scrob сервер', description: 'Адрес вашего сервера Scrob, включая протокол и порт' },
            onChange: ratingSettingsChanged
        });
        Lampa.SettingsApi.addParam({
            component: SETTINGS_ID,
            param: { name: API_KEY, type: 'input', values: '', placeholder: 'Введите API-ключ Scrob', default: '' },
            field: { name: 'API-ключ Scrob', description: 'Хранится только в локальных настройках Lampa и не включается в код плагина' },
            onChange: ratingSettingsChanged
        });
        Lampa.SettingsApi.addParam({
            component: SETTINGS_ID,
            param: { name: 'lampa_scrob_test', type: 'button' },
            field: { name: 'Проверить подключение' },
            onChange: testConnection
        });
    }

    function ratingSettingsChanged() {
        clearTimeout(ratingSettingsTimer);
        ratingSettingsTimer = setTimeout(function () {
            ratingIndex = Object.create(null);
            seriesRatingRequests = Object.create(null);
            seriesRatingRetryAt = Object.create(null);
            ratingSyncStarted = false;
            ratingSyncRetryAt = 0;
            refreshRatingIndex();
        }, 800);
    }

    function testConnection() {
        if (!configured()) {
            Lampa.Noty.show('Укажите сервер и API-ключ Scrob в настройках');
            return;
        }
        historyRequest(1, function (result) {
            if (result && !result.error) Lampa.Noty.show('Подключение к Scrob работает');
            else Lampa.Noty.show('Ошибка Scrob' + (result && result.status ? ' (' + result.status + ')' : ''));
        });
    }

    function openSettings() {
        if (Lampa.Controller && Lampa.Controller.toggle) Lampa.Controller.toggle('settings');
        if (Lampa.Settings && Lampa.Settings.create) Lampa.Settings.create(SETTINGS_ID);
    }

    function installStyles() {
        if (document.getElementById(styleId)) return;
        var style = document.createElement('style');
        style.id = styleId;
        style.textContent =
            '.scrob-history__control-card{box-sizing:border-box;flex:0 0 calc(100% - 1em)!important;width:calc(100% - 1em)!important;height:auto!important;min-height:4.2em!important;margin:.35em .5em 1em!important;padding:.8em 1em!important;display:flex!important;flex-direction:column;justify-content:center;border-radius:.55em;background:rgba(255,255,255,.09);}' +
            '.scrob-history__control-card.focus{background:rgba(255,255,255,.2);outline:2px solid rgba(255,255,255,.65);}' +
            '.scrob-history__control-card .card__view,.scrob-history__control-card .card__title{display:none!important;}' +
            '.scrob-history__control-title{font-size:1em;line-height:1.25;}' +
            '.scrob-history__control-subtitle{margin-top:.25em;font-size:.78em;opacity:.72;}' +
            '.lampa-scrob-rating{position:absolute;left:4px;bottom:4px;z-index:3;box-sizing:border-box;min-height:1.55em;padding:.2em .42em;display:inline-flex;align-items:center;justify-content:center;gap:.28em;border-radius:.3em;background:rgba(30,120,65,.96);color:#fff;font-size:.92em;font-weight:700;line-height:1;white-space:nowrap;pointer-events:none;}' +
            '.lampa-scrob-rating__icon{width:1em;height:1em;display:inline-flex;align-items:center;justify-content:center;flex:0 0 1em;}' +
            '.lampa-scrob-rating__icon svg{display:block;width:100%;height:100%;}' +
            '.lampa-scrob-full-rating{position:static;min-height:1.5em;margin-left:.45em;padding:.2em .5em;font-size:.95em;vertical-align:middle;}' +
            '.scrob-history__date{position:absolute;left:4px;top:4px;z-index:3;padding:.18em .38em;border-radius:.3em;background:rgba(0,0,0,.68);color:#fff;font-size:.62em;}';
        document.head.appendChild(style);
    }

    function cardFor(event) {
        var media = event.media || {};
        var episode = media.type === 'episode';
        var tv = episode || media.type === 'series' || media.type === 'tv';
        var id = episode ? (media.show_tmdb_id || media.tmdb_id) : media.tmdb_id;
        var name = episode ? (media.show_title || media.title) : media.title;
        var card = {
            id: String(id || ''),
            tmdb_id: String(id || ''),
            source: 'tmdb',
            type: tv ? 'tv' : 'movie',
            poster_path: media.show_poster_path || media.poster_path || '',
            backdrop_path: media.show_backdrop_path || media.backdrop_path || '',
            vote_average: media.tmdb_rating || 0,
            overview: media.overview || '',
            release_date: media.release_date || '',
            first_air_date: media.release_date || '',
            user_rating: media.user_rating,
            scrob_watched_at: event.watched_at || media.last_watched_at || '',
            scrob_event_title: eventTitle(event)
        };
        if (tv) {
            card.name = name || 'Без названия';
            card.original_name = card.name;
        } else {
            card.title = name || 'Без названия';
            card.original_title = card.title;
        }
        return card;
    }

    function eventTitle(event) {
        var media = event.media || {};
        if (media.type !== 'episode') return media.title || 'Без названия';
        var show = media.show_title || media.title || 'Сериал';
        var season = media.season_number == null ? '' : 'S' + media.season_number;
        var episode = media.episode_number == null ? '' : 'E' + media.episode_number;
        var episodeTitle = media.title && media.title !== show ? ' · ' + media.title : '';
        return show + (season || episode ? ' · ' + season + episode : '') + episodeTitle;
    }

    function controlEntry(kind, title, subtitle) {
        return {
            id: 'scrob-control-' + kind,
            title: title,
            poster: './img/img_broken.svg',
            scrobControl: kind,
            scrobControlTitle: title,
            scrobControlSubtitle: subtitle || ''
        };
    }

    function HistoryScreen(object) {
        var active = false;
        var totalPages = 1;
        var seenSeries = Object.create(null);
        var catalog = Lampa.Component.get('category_full')(object);
        var scrobModule = catalog.components[catalog.components.length - 1];
        var self = this;

        function optionSummary() {
            var type = historyOptions.type === 'movie' ? 'Фильмы' : historyOptions.type === 'tv' ? 'Сериалы' : 'Все типы';
            var order = historyOptions.order === 'oldest' ? 'сначала старые' : 'сначала новые';
            return type + ' · ' + order;
        }

        function showOptions() {
            Lampa.Select.show({
                title: 'Фильтр и сортировка Scrob',
                items: [
                    { title: 'Все типы', type: 'type', value: 'all' },
                    { title: 'Фильмы', type: 'type', value: 'movie' },
                    { title: 'Сериалы', type: 'type', value: 'tv' },
                    { title: 'Сортировка', separator: true },
                    { title: 'Сначала новые просмотренные', type: 'order', value: 'newest' },
                    { title: 'Сначала старые просмотренные', type: 'order', value: 'oldest' }
                ],
                onBack: function () { Lampa.Controller.toggle('content'); },
                onSelect: function (item) {
                    if (!item || !item.type || !item.value) return;
                    if (item.type === 'type') historyOptions.type = item.value;
                    else historyOptions.order = item.value;
                    setTimeout(function () {
                        Lampa.Activity.replace({ url: '', title: 'История Scrob', component: HISTORY_ID, page: 1 });
                    }, 0);
                }
            });
        }

        function isTelevision(event) {
            var type = String((event.media || {}).type || '').toLowerCase();
            return type === 'episode' || type === 'series' || type === 'tv';
        }

        function seriesKeyForEvent(event) {
            var media = event && event.media || {};
            if (!isTelevision(event)) return '';
            var id = media.show_tmdb_id || media.tmdb_id;
            if (/^\d+$/.test(String(id || ''))) return 'id:' + String(id);
            var title = String(media.show_title || media.title || '').trim().toLowerCase();
            return title ? 'title:' + title : '';
        }

        function filteredCards(events, seen) {
            seen = seen || Object.create(null);
            var cards = [];
            (events || []).filter(function (event) {
                if (historyOptions.type === 'movie') return !isTelevision(event);
                if (historyOptions.type === 'tv') return isTelevision(event);
                return true;
            }).sort(function (left, right) {
                var leftDate = new Date(left.watched_at || (left.media || {}).last_watched_at || 0).getTime() || 0;
                var rightDate = new Date(right.watched_at || (right.media || {}).last_watched_at || 0).getTime() || 0;
                return historyOptions.order === 'oldest' ? leftDate - rightDate : rightDate - leftDate;
            }).forEach(function (event) {
                var television = isTelevision(event);
                if (television) {
                    var seriesKey = seriesKeyForEvent(event);
                    if (seriesKey && seen[seriesKey]) return;
                    if (seriesKey) seen[seriesKey] = true;
                }
                var card = cardFor(event);
                if (!/^\d+$/.test(card.id)) return;
                if (television) {
                    card.type = 'tv';
                    card.media_type = 'tv';
                    if (String((event.media || {}).type || '').toLowerCase() === 'episode') card.user_rating = undefined;
                    card.scrob_event_title = card.name;
                }
                cards.push(card);
            });
            return cards;
        }

        function rawPageFor(displayPage) {
            return historyOptions.order === 'oldest'
                ? Math.max(1, totalPages - displayPage + 1)
                : displayPage;
        }

        function loadPage(page, callback) {
            if (!configured()) {
                callback({ error: 'not_configured' });
                return;
            }
            historyRequest(page, function (data) {
                if (!active) return;
                if (!data.error) totalPages = Math.max(1, Number(data.total_pages || 1));
                callback(data);
            });
        }

        function rowsFor(cards, includeEmpty, includeFilter) {
            var rows = [];
            if (includeFilter) rows.push(controlEntry('filters', 'Фильтр и сортировка', optionSummary()));
            cards.forEach(function (card) { rows.push(card); });
            if (includeEmpty && rows.length === (includeFilter ? 1 : 0)) {
                rows.push(controlEntry('empty', 'История Scrob пуста', 'Для выбранного фильтра совпадений нет'));
            }
            return rows;
        }

        function buildFirstPage(displayPage, firstResponse) {
            var wantedRawPage = rawPageFor(displayPage);
            function finish(data) {
                if (data.error) {
                    var message = data.error === 'not_configured'
                        ? 'Задайте сервер и API-ключ Scrob в настройках плагина'
                        : 'Ошибка загрузки. Нажмите, чтобы повторить';
                    catalog.build({
                        results: [controlEntry(data.error === 'not_configured' ? 'settings' : 'retry', message, '')],
                        total_pages: 1
                    });
                    return;
                }
                var events = data.results || [];
                var cards = filteredCards(events, seenSeries);
                if (!cards.length && displayPage < totalPages) {
                    buildFirstPage(displayPage + 1);
                    return;
                }
                object.page = displayPage;
                catalog.build({ results: rowsFor(cards, !cards.length, true), total_pages: totalPages });
            }

            if (firstResponse && wantedRawPage === 1) finish(firstResponse);
            else loadPage(wantedRawPage, finish);
        }

        scrobModule.onInstance = function (item, data) {
            item.use({
                onFocus: function () {
                    setRatingActionName(data);
                    if (!data.scrobControl) Lampa.Background.change(Lampa.Utils.cardImgBackground(data));
                },
                onEnter: function () {
                    if (data.scrobControl) {
                        if (data.scrobControl === 'filters') showOptions();
                        else if (data.scrobControl === 'settings') openSettings();
                        else if (data.scrobControl === 'retry') {
                            Lampa.Activity.replace({ url: '', title: 'История Scrob', component: HISTORY_ID, page: 1 });
                        }
                        return;
                    }
                    Lampa.Activity.push({
                        url: '',
                        title: data.scrob_event_title || data.title || data.name,
                        component: 'full',
                        page: 1,
                        id: data.id,
                        method: data.name ? 'tv' : 'movie',
                        source: 'tmdb',
                        card: data
                    });
                }
            });

            var create = item.create;
            item.create = function () {
                create.call(item);
                var element = item.render(true);
                if (data.scrobControl) {
                    element.classList.add('scrob-history__control-card');
                    var controlTitle = document.createElement('div');
                    controlTitle.className = 'scrob-history__control-title';
                    controlTitle.textContent = data.scrobControlTitle || data.title || '';
                    var controlSubtitle = document.createElement('div');
                    controlSubtitle.className = 'scrob-history__control-subtitle';
                    controlSubtitle.textContent = data.scrobControlSubtitle || '';
                    element.appendChild(controlTitle);
                    element.appendChild(controlSubtitle);
                    return;
                }

                var view = element.querySelector('.card__view');
                if (!view) return;
                decorateCardElement(element, data);
                if (data.scrob_watched_at) {
                    var oldDate = view.querySelector('.scrob-history__date');
                    if (oldDate) oldDate.remove();
                    var watchedAt = new Date(data.scrob_watched_at);
                    if (!isNaN(watchedAt.getTime())) {
                        var date = document.createElement('div');
                        date.className = 'scrob-history__date';
                        date.textContent = watchedAt.toLocaleDateString();
                        view.appendChild(date);
                    }
                }
            };
        };

        scrobModule.onCreate = function () {
            if (!configured()) {
                catalog.build({
                    results: [controlEntry('settings', 'Настройте подключение Scrob', 'Откройте настройки плагина')],
                    total_pages: 1
                });
                return;
            }
            self.activity.loader(true);
            loadPage(1, function (firstPage) { buildFirstPage(1, firstPage); });
        };

        scrobModule.onNext = function (resolve, reject) {
            function loadNextMatching(displayPage) {
                loadPage(rawPageFor(displayPage), function (data) {
                    if (data.error) {
                        Lampa.Noty.show('Не удалось загрузить следующую страницу Scrob');
                        reject(data);
                        return;
                    }
                    var cards = filteredCards(data.results || [], seenSeries);
                    if (!cards.length && displayPage < totalPages) {
                        object.page++;
                        loadNextMatching(object.page);
                        return;
                    }
                    resolve({ results: cards, total_pages: totalPages });
                });
            }
            loadNextMatching(object.page);
        };

        this.create = function () {
            active = true;
            catalog.activity = this.activity;
            catalog.create();
            return this.render();
        };
        this.start = function () { catalog.start(); };
        this.pause = function () { catalog.pause(); };
        this.stop = function () { catalog.stop(); };
        this.refresh = function () { catalog.refresh(); };
        this.destroy = function () { active = false; catalog.destroy(); };
        this.render = function () { return catalog.render(); };
    }

    function addHistoryMenu() {
        var menu = $('.menu .menu__list').eq(0);
        if (!menu.length || menu.find('.lampa-scrob-plugin-menu').length) return;
        var button = $('<li class="menu__item selector lampa-scrob-plugin-menu"><div class="menu__ico"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 2l2.9 6.1 6.7.9-4.9 4.7 1.2 6.7L12 17.2l-5.9 3.2 1.1-6.7-4.9-4.7 6.8-.9z"/></svg></div><div class="menu__text">История Scrob</div></li>');
        button.on('hover:enter', function () {
            Lampa.Activity.push({ url: '', title: 'История Scrob', component: HISTORY_ID, page: 1 });
        });
        menu.append(button);
    }

    function ratingMenuTitle(card) {
        var rating = ratingFor(card);
        return isFinite(Number(rating)) && Number(rating) > 0 ? 'Изменить оценку в Scrob' : 'Оценить в Scrob';
    }

    function setRatingActionName(card) {
        if (ratingPlugin && card) ratingPlugin.name = ratingMenuTitle(card);
    }

    function canMarkWatchedManually(card) {
        if (!card || watchedFor(card)) return false;
        var isSeries = mediaType(card) === 'tv' || mediaType(card) === 'episode' || card.type === 'series' || !!card.name || !!card.original_name;
        return !isSeries || (card.season_number != null && card.episode_number != null);
    }

    function launchWatchedAction(card) {
        if (!configured()) {
            openSettings();
            return;
        }

        var isSeries = mediaType(card) === 'tv' || mediaType(card) === 'episode' || card.type === 'series' || !!card.name || !!card.original_name;
        var season = isSeries ? Number(card.season_number) : -1;
        var episode = isSeries ? Number(card.episode_number) : -1;
        markWatched(
            card,
            card.title || card.name || card.original_title || card.original_name || '',
            season,
            episode,
            function (error) {
                if (!error) Lampa.Noty.show('Просмотр отмечен в Scrob');
                else Lampa.Noty.show('Не удалось отметить просмотр в Scrob');
            },
            true
        );
    }

    function launchRating(card) {
        var type = mediaType(card);
        var isSeries = type === 'tv' || type === 'episode';
        if (!configured()) {
            openSettings();
            return;
        }

        refreshRatingIndex();
        var current = ratingFor(card);
        var items = [
            { title: '10 — шедевр', rating: 10 },
            { title: '9 — отлично', rating: 9 },
            { title: '8 — очень хорошо', rating: 8 },
            { title: '7 — хорошо', rating: 7 },
            { title: '6 — неплохо', rating: 6 },
            { title: '5 — посредственно', rating: 5 },
            { title: '4 — ниже среднего', rating: 4 },
            { title: '3 — плохо', rating: 3 },
            { title: '2 — очень плохо', rating: 2 },
            { title: '1 — ужасно', rating: 1 }
        ];
        Lampa.Select.show({
            title: isFinite(Number(current)) && Number(current) > 0 ? 'Изменить оценку · сейчас ' + current + '/10' : 'Оценка Scrob',
            items: items,
            onBack: function () { Lampa.Controller.toggle('content'); },
            onSelect: function (selected) {
                saveRating(card, selected.rating, function (error) {
                    if (!error) {
                        updateCachedRating(card, selected.rating);
                        if (isSeries) Lampa.Noty.show('Оценка сериала отправлена в Scrob');
                        else if (watchedFor(card)) Lampa.Noty.show('Оценка отправлена в Scrob');
                        else {
                            markWatched(
                                card,
                                card.title || card.name || card.original_title || card.original_name || '',
                                -1,
                                -1,
                                function (watchedError) {
                                    if (watchedError) Lampa.Noty.show('Оценка отправлена, но просмотр не отмечен в Scrob');
                                    else Lampa.Noty.show('Оценка и просмотр отправлены в Scrob');
                                },
                                true
                            );
                        }
                    } else Lampa.Noty.show('Не удалось отправить оценку в Scrob');
                });
            }
        });
    }

    function addRatingAction() {
        Lampa.Manifest = Lampa.Manifest || {};
        Lampa.Manifest.plugins = Lampa.Manifest.plugins || [];
        var existing = Lampa.Manifest.plugins.filter(function (plugin) { return plugin && plugin.scrobRatingAction; })[0];
        if (existing) {
            ratingPlugin = existing;
            return;
        }
        ratingPlugin = {
            type: 'video',
            name: 'Оценить в Scrob',
            scrobRatingAction: true,
            onContextMenu: function (card) { return { title: ratingMenuTitle(card) }; },
            onContextLauch: function (card) {
                ratingPlugin.name = ratingMenuTitle(card);
                launchRating(card);
            }
        };
        Lampa.Manifest.plugins.push(ratingPlugin);
    }

    function bindScrobUiHooks() {
        if (scrobUiHooksBound || !Lampa.Listener || !Lampa.Listener.follow) return;
        scrobUiHooksBound = true;
        Lampa.Listener.follow('full', function (event) {
            if (!event) return;
            if (event.type === 'complite') {
                currentFullCard = fullCardFromEvent(event);
                currentFullBody = fullBodyFromEvent(event);
                if (currentFullCard) rememberCard(currentFullCard);
                refreshRatingIndex();
                decorateFullRating();
            }
            if (event.type === 'options') {
                var card = currentFullCard || fullCardFromEvent(event);
                if (!card) return;
                event.options = event.options || [];
                if (!event.options.some(function (option) { return option && option.scrobRatingAction; })) {
                    event.options.push({
                        title: ratingMenuTitle(card),
                        scrobRatingAction: true,
                        onSelect: function () { launchRating(card); }
                    });
                }
                if (canMarkWatchedManually(card) && !event.options.some(function (option) { return option && option.scrobWatchedAction; })) {
                    event.options.push({
                        title: 'Просмотрено в Scrob',
                        scrobWatchedAction: true,
                        onSelect: function () { launchWatchedAction(card); }
                    });
                }
            }
        });
    }

    function bindPlayback() {
        if (Lampa.Player && Lampa.Player.listener && !playerReadyBound) {
            playerReadyBound = true;
            Lampa.Player.listener.follow('ready', function (event) {
                var data = event && event.data && typeof event.data === 'object' ? event.data : event || {};
                var card = data.card || data;
                if (!card || typeof card !== 'object') return;
                var season = parseInt(data.season != null ? data.season : data.season_number, 10);
                var episode = parseInt(data.episode != null ? data.episode : data.episode_number, 10);
                activePlayback = {
                    card: card,
                    title: String(data.title || data.name || card.title || card.name || ''),
                    season: isNaN(season) ? (parseInt(card.season_number, 10) || -1) : season,
                    episode: isNaN(episode) ? (parseInt(card.episode_number, 10) || -1) : episode,
                    sent: false
                };
                rememberCard(card);
            });
        }
        if (Lampa.PlayerVideo && Lampa.PlayerVideo.listener && !playerEndedBound) {
            playerEndedBound = true;
            Lampa.PlayerVideo.listener.follow('ended', function () {
                if (!activePlayback || activePlayback.sent) return;
                activePlayback.sent = true;
                markWatched(activePlayback.card, activePlayback.title, activePlayback.season, activePlayback.episode);
            });
        }
    }

    function rememberCard(card) {
        if (!card || typeof card !== 'object') return;
        var id = card.tmdb_id || card.id;
        if (!id) return;
        var isTv = !!(card.name || card.original_name || card.type === 'tv' || card.type === 'series' || card.type === 'episode');
        var key = (isTv ? 'tv_' : 'movie_') + String(id);
        recentCards[key] = card;
        if (Lampa.Timeline && typeof Lampa.Timeline.link === 'function') {
            try {
                var link = Lampa.Timeline.link(card);
                if (typeof link === 'string') recentCards[link] = card;
                else if (link && typeof link.card === 'string') recentCards[link.card] = card;
            } catch (e) {}
        }
        var keys = Object.keys(recentCards);
        if (keys.length > 150) delete recentCards[keys[0]];
    }

    function hookActivityCards() {
        if (activityHooksBound || !Lampa.Activity) return;
        activityHooksBound = true;
        ['push', 'replace'].forEach(function (method) {
            var original = Lampa.Activity[method];
            if (typeof original !== 'function') return;
            Lampa.Activity[method] = function (object) {
                if (object && object.card) rememberCard(object.card);
                if (object && object.movie) rememberCard(object.movie);
                return original.apply(this, arguments);
            };
        });
    }

    function hookTimelineCompletion() {
        if (timelineUpdateBound || !Lampa.Timeline || typeof Lampa.Timeline.update !== 'function') return;
        timelineUpdateBound = true;
        var original = Lampa.Timeline.update;
        Lampa.Timeline.update = function (params) {
            var data = params;
            if (typeof data === 'string') data = parseJson(data);
            var result = original.apply(this, arguments);
            if (!data || typeof data !== 'object' || !data.card) return result;

            var key = String(data.card);
            var previous = timelineProgress[key];
            var percent = Number(data.percent);
            timelineProgress[key] = percent;
            if (percent < 100) return result;
            if (previous === 100) return result;

            var card = recentCards[key];
            if (!card) return result;
            var isTv = !!(card.name || card.original_name || card.type === 'tv' || card.type === 'series' || card.type === 'episode');
            var season = data.season != null ? Number(data.season) : Number(card.season_number);
            var episode = data.episode != null ? Number(data.episode) : Number(card.episode_number);
            if (isTv && (!isFinite(season) || !isFinite(episode))) return result;

            markWatched(
                card,
                card.title || card.name || card.original_title || card.original_name || '',
                isTv ? season : -1,
                isTv ? episode : -1
            );
            return result;
        };
    }

    function start() {
        if (!window.Lampa || window.lampaScrobStandaloneLoaded) return;
        window.lampaScrobStandaloneLoaded = true;
        installStyles();
        installSettings();
        if (!Lampa.Component.get(HISTORY_ID)) Lampa.Component.add(HISTORY_ID, HistoryScreen);
        addHistoryMenu();
        addRatingAction();
        hookActivityCards();
        hookTimelineCompletion();
        bindPlayback();
        bindScrobUiHooks();
        observeCards();
        refreshRatingIndex();
        setInterval(refreshRatingIndex, 30000);
    }

    function waitForLampa() {
        var tries = 0;
        var timer = setInterval(function () {
            tries++;
            if (window.Lampa && Lampa.Component && Lampa.Listener) {
                clearInterval(timer);
                if (window.appready) start();
                else Lampa.Listener.follow('app', function (event) {
                    if (event.type === 'ready') start();
                });
            } else if (tries > 80) clearInterval(timer);
        }, 250);
    }

    waitForLampa();
})();
