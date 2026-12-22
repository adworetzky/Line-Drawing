/**
 * Photo look: levels, midtones, contrast, brightness, saturation, sharpness and invert,
 * applied to RGBA pixels in place before any style traces the photo. Alpha is left alone,
 * so a removed background keeps its edges.
 */
const Photo = (function () {
    'use strict';

    const NEUTRAL = {
        brightness: 0,
        contrast: 0,
        midtones: 0,
        black: 0,
        white: 100,
        saturation: 0,
        sharpness: 0,
        invert: false
    };

    function isNeutral(a) {
        return Object.keys(NEUTRAL).every(function (k) {
            return (a[k] || NEUTRAL[k]) === NEUTRAL[k];
        });
    }

    // Tone curve as a lookup table: levels, then midtones, contrast, brightness, invert.
    function toneTable(a) {
        const t = new Uint8ClampedArray(256);
        const lo = a.black / 100;
        const hi = Math.max(lo + 0.01, a.white / 100);
        const gamma = Math.pow(3, -a.midtones / 100);
        const f = Math.tan(((a.contrast / 100) * 0.95 + 1) * (Math.PI / 4));
        for (let i = 0; i < 256; i++) {
            let v = Math.min(1, Math.max(0, (i / 255 - lo) / (hi - lo)));
            v = Math.pow(v, gamma);
            v = (v - 0.5) * f + 0.5 + (a.brightness / 100) * 0.5;
            v = Math.min(1, Math.max(0, v));
            if (a.invert) v = 1 - v;
            t[i] = Math.round(v * 255);
        }
        return t;
    }

    // Two box passes each way, close to a Gaussian. rgb is 3 floats per pixel.
    function blur3(rgb, w, h, r) {
        const a = new Float32Array(rgb);
        const b = new Float32Array(rgb.length);
        const n = 2 * r + 1;
        for (let pass = 0; pass < 2; pass++) {
            for (let y = 0; y < h; y++) {
                const row = y * w;
                for (let c = 0; c < 3; c++) {
                    let s = 0;
                    for (let k = -r; k <= r; k++)
                        s += a[(row + Math.min(w - 1, Math.max(0, k))) * 3 + c];
                    for (let x = 0; x < w; x++) {
                        b[(row + x) * 3 + c] = s / n;
                        s +=
                            a[(row + Math.min(w - 1, x + r + 1)) * 3 + c] -
                            a[(row + Math.max(0, x - r)) * 3 + c];
                    }
                }
            }
            for (let x = 0; x < w; x++) {
                for (let c = 0; c < 3; c++) {
                    let s = 0;
                    for (let k = -r; k <= r; k++)
                        s += b[(Math.min(h - 1, Math.max(0, k)) * w + x) * 3 + c];
                    for (let y = 0; y < h; y++) {
                        a[(y * w + x) * 3 + c] = s / n;
                        s +=
                            b[(Math.min(h - 1, y + r + 1) * w + x) * 3 + c] -
                            b[(Math.max(0, y - r) * w + x) * 3 + c];
                    }
                }
            }
        }
        return a;
    }

    /** Change data (RGBA bytes, w x h) in place to the look a describes. */
    function adjust(data, w, h, a) {
        a = Object.assign({}, NEUTRAL, a);
        const n = w * h;
        const sat = 1 + a.saturation / 100;
        const rgb = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
            const r = data[i * 4];
            const g = data[i * 4 + 1];
            const b = data[i * 4 + 2];
            const l = 0.299 * r + 0.587 * g + 0.114 * b;
            rgb[i * 3] = l + (r - l) * sat;
            rgb[i * 3 + 1] = l + (g - l) * sat;
            rgb[i * 3 + 2] = l + (b - l) * sat;
        }
        // Sharpness: unsharp mask above zero, a soft blur below it. Radius follows photo size.
        if (a.sharpness) {
            const r = Math.max(1, Math.round(Math.max(w, h) / 800)) * (a.sharpness < 0 ? 2 : 1);
            const soft = blur3(rgb, w, h, r);
            const amt = a.sharpness > 0 ? (a.sharpness / 100) * 2 : a.sharpness / 100;
            for (let i = 0; i < rgb.length; i++) rgb[i] += amt * (rgb[i] - soft[i]);
        }
        const t = toneTable(a);
        for (let i = 0; i < n; i++) {
            for (let c = 0; c < 3; c++) {
                const v = rgb[i * 3 + c];
                data[i * 4 + c] = t[v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v)];
            }
        }
    }

    /** Black and white points (percent) that stretch the photo's tones to full range. */
    function autoLevels(data) {
        const hist = new Uint32Array(256);
        let total = 0;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 128) continue; // skip a removed background
            hist[Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])]++;
            total++;
        }
        if (!total) return { black: 0, white: 100 };
        const cut = total * 0.005;
        let lo = 0;
        let hi = 255;
        for (let s = 0; lo < 255 && s + hist[lo] <= cut; lo++) s += hist[lo];
        for (let s = 0; hi > 0 && s + hist[hi] <= cut; hi--) s += hist[hi];
        if (hi - lo < 10) return { black: 0, white: 100 };
        return { black: Math.round((lo / 255) * 100), white: Math.round((hi / 255) * 100) };
    }

    return {
        NEUTRAL: NEUTRAL,
        isNeutral: isNeutral,
        adjust: adjust,
        autoLevels: autoLevels,
        _toneTable: toneTable
    };
})();

/* global module */
if (typeof module !== 'undefined') module.exports = Photo;
