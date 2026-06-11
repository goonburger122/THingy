/**
 * Weather Header Fix - SillyTavern Extension
 * 
 * Lightweight extension that parses weather header blocks from LLM responses
 * and renders cinematic weather headers. Replaces the weather processing that
 * was bundled into LumiverseHelper's Chat Sheld feature.
 * 
 * How it works:
 * 1. Hooks into ST's message rendering events
 * 2. Detects <!-- CHAPTER_UI_START -->...<!-- CHAPTER_UI_END --> blocks
 * 3. Parses [weather_header] key=value fields
 * 4. Removes raw weather block from message text
 * 5. Renders a proper HTML header with pre-defined safe CSS
 * 
 * This prevents the "CSS ERROR: missing '{'" that occurs when ST's native
 * pipeline tries to parse raw CSS snippets embedded in message content.
 */

(function() {
    'use strict';

    const MODULE_NAME = 'weather-header-fix';
    const DEBUG = false;

    // ── State ──────────────────────────────────────────────────────────────

    /** Track which message elements have been processed to avoid duplicates */
    let processedElements = new WeakSet();

    /** Throttle timer for stream processing */
    let streamThrottleTimer = null;

    /** Whether extension is initialized */
    let initialized = false;

    // ── Weather Data ───────────────────────────────────────────────────────

    /**
     * Weather condition to image URL mapping.
     * These are the ONLY approved image URLs from the weather prompt spec.
     */
    const WEATHER_IMAGES = {
        'Clear':        'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/sunny%20day.png?raw=true',
        'Sunny':        'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/sunny%20day.png?raw=true',
        'Rain':         'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/Rainy%20day.png?raw=true',
        'Storm':        'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/Rainy%20day.png?raw=true',
        'Night':        'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/clear%20night.jpg?raw=true',
        'Rain Night':   'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/rain%20night.png?raw=true',
        'Snow':         'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/snow%20day.png?raw=true',
        'Snow Night':   'https://github.com/kittylotus/-KittyLotus-extras/blob/main/weather/snow%20night.png?raw=true',
    };

    /**
     * Default image to use when condition doesn't match known values
     */
    const DEFAULT_IMAGE = WEATHER_IMAGES['Clear'];

    // ── Logging ────────────────────────────────────────────────────────────

    function log(...args) {
        if (DEBUG) console.log(`[${MODULE_NAME}]`, ...args);
    }

    function warn(...args) {
        console.warn(`[${MODULE_NAME}]`, ...args);
    }

    function error(...args) {
        console.error(`[${MODULE_NAME}]`, ...args);
    }

    // ── Utility Functions ──────────────────────────────────────────────────

    /**
     * Escape HTML special characters to prevent XSS
     * @param {string} text 
     * @returns {string}
     */
    function escapeHtml(text) {
        if (!text) return '';
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    /**
     * Decode common HTML entities that ST may escape in message content.
     * When ST's sanitizer processes messages, it sometimes converts
     * < > " ' & to their entity equivalents. We need to decode these
     * before parsing weather blocks.
     * @param {string} text 
     * @returns {string}
     */
    function decodeHtmlEntities(text) {
        if (!text) return '';
        const textarea = document.createElement('textarea');
        textarea.innerHTML = text;
        return textarea.value;
    }

    /**
     * Get the SillyTavern context object
     * @returns {Object|null}
     */
    function getSTContext() {
        if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
            return SillyTavern.getContext();
        }
        if (typeof window !== 'undefined' && window.SillyTavern && window.SillyTavern.getContext) {
            return window.SillyTavern.getContext();
        }
        return null;
    }

    /**
     * Get ST's event source and event types
     * @returns {{eventSource: Object|null, eventTypes: Object|null}}
     */
    function getSTEvents() {
        const ctx = getSTContext();
        if (!ctx) return { eventSource: null, eventTypes: null };
        return {
            eventSource: ctx.eventSource || null,
            eventTypes: ctx.eventTypes || null,
        };
    }

    // ── Weather Block Parser ───────────────────────────────────────────────

    /**
     * Parse a weather header block from raw message text.
     * 
     * Expected format:
     * <!-- CHAPTER_UI_START -->
     * <payload>
     * [weather_header]
     * style=RAIN
     * time=Morning
     * location=Tokyo
     * condition=Rain
     * img_url=...
     * img_alt=...
     * [/weather_header]
     * </payload>
     * <!-- CHAPTER_UI_END -->
     * 
     * @param {string} text - Raw message text/HTML
     * @returns {{fields: Object, fullMatch: string}|null}
     */
    function parseWeatherBlock(text) {
        if (!text || typeof text !== 'string') return null;

        // Match the entire weather block: HTML comments + payload + weather_header
        // Flexible whitespace and newlines
        const blockRegex = /<!--\s*CHAPTER_UI_START\s*-->\s*<payload>\s*\[weather_header\]([\s\S]*?)\[\/weather_header\]\s*<\/payload>\s*<!--\s*CHAPTER_UI_END\s*-->/i;
        let match = text.match(blockRegex);
        
        // Fallback: try with decoded HTML entities
        // ST sometimes escapes < > to &lt; &gt; during sanitization
        if (!match) {
            const decoded = decodeHtmlEntities(text);
            if (decoded !== text) {
                match = decoded.match(blockRegex);
            }
        }
        
        if (!match) return null;

        const fieldText = match[1];
        const fields = {};

        // Parse key=value pairs, one per line
        // Handles: key=value, key= value with spaces, key=https://url/with/slashes
        const lines = fieldText.split('\n');
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            
            const key = trimmed.substring(0, eqIdx).trim();
            const value = trimmed.substring(eqIdx + 1).trim();
            
            if (key && value) {
                fields[key] = value;
            }
        }

        // Validate required fields
        if (!fields.style) {
            log('Weather block found but missing required "style" field');
            return null;
        }

        log('Parsed weather block:', { style: fields.style, condition: fields.condition, location: fields.location });

        return {
            fields,
            fullMatch: match[0],
        };
    }

    /**
     * Resolve the correct image URL based on condition and time/style.
     * @param {Object} fields - Parsed weather fields
     * @returns {string}
     */
    function resolveImageUrl(fields) {
        const condition = (fields.condition || '').trim();
        const style = (fields.style || '').trim().toUpperCase();
        const time = (fields.time || '').trim();
        
        // If img_url is explicitly provided and valid, use it
        if (fields.img_url && fields.img_url.startsWith('http')) {
            return fields.img_url;
        }

        // Determine combined condition
        const conditionLower = condition.toLowerCase();
        const isNight = style === 'NIGHT' || time.toLowerCase().includes('night') || time.toLowerCase().includes('evening');
        const isRain = conditionLower.includes('rain') || conditionLower.includes('storm');
        const isSnow = conditionLower.includes('snow');
        const isClear = conditionLower.includes('clear') || conditionLower.includes('sunny');

        // Map to approved image
        if (isSnow && isNight) return WEATHER_IMAGES['Snow Night'];
        if (isSnow) return WEATHER_IMAGES['Snow'];
        if (isRain && isNight) return WEATHER_IMAGES['Rain Night'];
        if (isRain) return WEATHER_IMAGES['Rain'];
        if (isNight) return WEATHER_IMAGES['Night'];
        if (isClear) return WEATHER_IMAGES['Clear'];

        // Fallback based on style
        if (style === 'RAIN') return WEATHER_IMAGES['Rain'];
        if (style === 'NIGHT') return WEATHER_IMAGES['Night'];
        if (style === 'FOG') return WEATHER_IMAGES['Night'];
        if (style === 'GLARE') return WEATHER_IMAGES['Sunny'];

        return DEFAULT_IMAGE;
    }

    // ── DOM Manipulation ───────────────────────────────────────────────────

    /**
     * Create the weather header HTML element.
     * @param {Object} fields - Parsed weather fields
     * @returns {HTMLElement}
     */
    function createWeatherHeader(fields) {
        const style = (fields.style || 'RAIN').toUpperCase();
        const time = fields.time || '';
        const location = fields.location || '';
        const condition = fields.condition || '';
        const imgUrl = resolveImageUrl(fields);
        const imgAlt = fields.img_alt || condition || 'Weather';

        const container = document.createElement('div');
        container.className = 'weather-header';
        container.dataset.style = style;
        container.setAttribute('role', 'img');
        container.setAttribute('aria-label', `Weather: ${condition} at ${location}, ${time}`);

        container.innerHTML = `
            <img class="wh-bg" src="${escapeHtml(imgUrl)}" alt="${escapeHtml(imgAlt)}" loading="lazy">
            <div class="wh-overlay"></div>
            <div class="wh-content">
                <div class="wh-meta">
                    <span class="wh-condition">${escapeHtml(condition)}</span>
                    <span class="wh-separator">\u2022</span>
                    <span class="wh-time">${escapeHtml(time)}</span>
                </div>
                <div class="wh-location">${escapeHtml(location)}</div>
            </div>
        `;

        return container;
    }

    /**
     * Process a single message element to extract and render weather headers.
     * @param {HTMLElement} mesTextEl - The .mes_text element
     * @returns {boolean} True if a weather header was found and rendered
     */
    function processMessageElement(mesTextEl) {
        if (!mesTextEl || processedElements.has(mesTextEl)) return false;

        // Check if this message already has a rendered weather header
        const parent = mesTextEl.closest('.mes') || mesTextEl.parentElement;
        if (parent && parent.querySelector('.weather-header')) {
            processedElements.add(mesTextEl);
            return false;
        }

        // Get the raw HTML content
        const rawHtml = mesTextEl.innerHTML;
        if (!rawHtml || !rawHtml.includes('CHAPTER_UI')) return false;

        // Parse weather block (tries raw first, then decoded entities)
        const weather = parseWeatherBlock(rawHtml);
        if (!weather) return false;

        log('Processing weather header for message:', { style: weather.fields.style, location: weather.fields.location });

        // Remove the raw weather block from message text.
        // innerHTML may have HTML-encoded entities (&lt; instead of <).
        // If the parser matched decoded text, we decode innerHTML before removing.
        const decodedHtml = decodeHtmlEntities(rawHtml);
        const needsDecode = decodedHtml !== rawHtml && decodedHtml.includes(weather.fullMatch);
        const workHtml = needsDecode ? decodedHtml : rawHtml;
        
        const cleanedHtml = workHtml.replace(weather.fullMatch, '').trim();
        
        // Only update if we actually removed something
        if (cleanedHtml !== workHtml) {
            mesTextEl.innerHTML = cleanedHtml || '<!-- -->';
        }

        // Insert the rendered header before the message text container
        const messageContentEl = mesTextEl.closest('.mes_content') || mesTextEl;
        const header = createWeatherHeader(weather.fields);
        
        // Insert at the beginning of the message content
        if (messageContentEl.firstChild) {
            messageContentEl.insertBefore(header, messageContentEl.firstChild);
        } else {
            messageContentEl.appendChild(header);
        }

        processedElements.add(mesTextEl);
        return true;
    }

    /**
     * Process all messages in the chat.
     * Called on init and chat switch.
     */
    function processAllMessages() {
        log('Processing all messages');
        const mesTextElements = document.querySelectorAll('.mes_text');
        let count = 0;
        
        for (const el of mesTextElements) {
            if (processMessageElement(el)) {
                count++;
            }
        }
        
        if (count > 0) {
            log(`Rendered ${count} weather header(s)`);
        }
    }

    /**
     * Process only the last message (for new messages).
     */
    function processLastMessage() {
        const lastMes = document.querySelector('.mes:last-child .mes_text, .last_mes .mes_text');
        if (lastMes) {
            processMessageElement(lastMes);
        }
    }

    // ── Event Handlers ─────────────────────────────────────────────────────

    /**
     * Handle CHARACTER_MESSAGE_RENDERED event.
     * Fires when ST renders a new character message.
     */
    function onCharacterMessageRendered() {
        log('CHARACTER_MESSAGE_RENDERED');
        // Small delay to ensure DOM is fully updated
        requestAnimationFrame(() => {
            processLastMessage();
        });
    }

    /**
     * Handle MESSAGE_EDITED event.
     * Fires when a message is edited (including after streaming completes).
     */
    function onMessageEdited(mesId) {
        log('MESSAGE_EDITED', mesId);
        requestAnimationFrame(() => {
            processAllMessages();
        });
    }

    /**
     * Handle MESSAGE_SWIPED event.
     * Fires when user navigates to a different swipe.
     */
    function onMessageSwiped() {
        log('MESSAGE_SWIPED');
        // Clear processed set since content changed
        processedElements = new WeakSet();
        requestAnimationFrame(() => {
            processAllMessages();
        });
    }

    /**
     * Handle CHAT_CHANGED event.
     * Fires when switching to a different chat.
     */
    function onChatChanged() {
        log('CHAT_CHANGED');
        // Clear processed set for new chat
        processedElements = new WeakSet();
        // Delay to allow ST to render the chat
        setTimeout(() => {
            processAllMessages();
        }, 500);
    }

    /**
     * Handle STREAM_TOKEN_RECEIVED event.
     * Throttled to avoid excessive DOM queries during streaming.
     */
    function onStreamToken() {
        if (streamThrottleTimer) return;
        
        streamThrottleTimer = setTimeout(() => {
            streamThrottleTimer = null;
            // During streaming, only check the last message
            const lastMes = document.querySelector('.mes:last-child .mes_text');
            if (lastMes && !processedElements.has(lastMes)) {
                const rawHtml = lastMes.innerHTML;
                // Only process if we see the complete weather block
                if (rawHtml && rawHtml.includes('CHAPTER_UI_END')) {
                    processMessageElement(lastMes);
                }
            }
        }, 150); // Throttle to ~6.5fps - enough for smooth rendering without lag
    }

    // ── Initialization ─────────────────────────────────────────────────────

    /**
     * Subscribe to ST events.
     */
    function subscribeToEvents() {
        const { eventSource, eventTypes } = getSTEvents();
        if (!eventSource || !eventTypes) {
            warn('Event source not available, retrying in 2s...');
            setTimeout(subscribeToEvents, 2000);
            return;
        }

        log('Subscribing to events');

        // New character message rendered
        if (eventTypes.CHARACTER_MESSAGE_RENDERED) {
            eventSource.on(eventTypes.CHARACTER_MESSAGE_RENDERED, onCharacterMessageRendered);
        }

        // Message edited (also fires after streaming completes)
        if (eventTypes.MESSAGE_EDITED) {
            eventSource.on(eventTypes.MESSAGE_EDITED, onMessageEdited);
        }

        // Message swiped
        if (eventTypes.MESSAGE_SWIPED) {
            eventSource.on(eventTypes.MESSAGE_SWIPED, onMessageSwiped);
        }

        // Chat changed (switched to different chat)
        if (eventTypes.CHAT_CHANGED) {
            eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
        }

        // Stream token received (for real-time weather header during generation)
        if (eventTypes.STREAM_TOKEN_RECEIVED) {
            eventSource.on(eventTypes.STREAM_TOKEN_RECEIVED, onStreamToken);
        }

        log('Event subscription complete');
    }

    /**
     * Initialize the extension.
     */
    function init() {
        if (initialized) return;
        
        log('Initializing Weather Header Fix v1.0.0');

        // Check if ST is available
        const ctx = getSTContext();
        if (!ctx) {
            warn('SillyTavern not detected, waiting...');
            setTimeout(init, 1000);
            return;
        }

        // Subscribe to events
        subscribeToEvents();

        // Process existing messages (for page reload / chat already loaded)
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => {
                setTimeout(processAllMessages, 500);
            });
        } else {
            setTimeout(processAllMessages, 500);
        }

        initialized = true;
        console.log(`[${MODULE_NAME}] Weather Header Fix initialized`);
    }

    // ── Entry Point ────────────────────────────────────────────────────────

    // Wait for SillyTavern to be ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // Also try immediately in case ST is already loaded
    if (typeof SillyTavern !== 'undefined') {
        init();
    }

})();
