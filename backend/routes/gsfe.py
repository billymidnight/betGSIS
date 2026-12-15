"""GSFE helpers that need the Flask backend.

Trading itself never touches Flask (the browser talks to Supabase directly).
This only serves the AI voice for the "30 seconds left" clock warning, using
the same OpenAI text-to-speech setup as the horse-racing commentary.
"""
import base64
import logging
import threading
from collections import OrderedDict
from datetime import datetime, timezone

from flask import Blueprint, jsonify, request

from supabase_client import get_admin_client, get_user_from_access_token

gsfe_bp = Blueprint('gsfe', __name__, url_prefix='/api/gsfe')

LINES = {
    30: [
        'Thirty seconds left on {name}! Get your orders in!',
        'Thirty seconds to the bell on {name}! Last chance to trade!',
        'This is your thirty second warning on {name}! Trading halts at the bell!',
        'Thirty seconds remaining, {name}! Final bids and offers, please!',
    ],
    10: [
        'Ten seconds! Ten seconds left on {name}!',
        'Ten seconds to the bell on {name}! Final orders now!',
        'Ten seconds remaining on {name}! Here comes the bell!',
    ],
}

# One clip per clock, shared by every listener, so OpenAI is called once per
# clock (per worker process) however many traders are online.
_clips = OrderedDict()
_lock = threading.Lock()
MAX_CLIPS = 50


def _synthesise(text):
    from services.commentary import (
        TTS_INSTRUCTIONS, TTS_MODEL, TTS_SPEED, TTS_VOICE, _get_client,
    )
    kwargs = {
        'model': TTS_MODEL, 'voice': TTS_VOICE, 'input': text,
        'speed': TTS_SPEED, 'response_format': 'mp3',
    }
    if 'gpt-4o' in TTS_MODEL and TTS_INSTRUCTIONS:
        kwargs['instructions'] = TTS_INSTRUCTIONS
    resp = _get_client().with_options(timeout=20, max_retries=1).audio.speech.create(**kwargs)
    return resp.read() if hasattr(resp, 'read') else bytes(resp)


@gsfe_bp.route('/clock-voice/<int:contract_id>', methods=['GET'])
def clock_voice(contract_id):
    """30- or 10-second warning (?at=30 or ?at=10) for the clock running now.

    The text is built here from the database, never from the request, so this
    cannot be used as a free text-to-speech service.
    """
    auth = request.headers.get('Authorization', '')
    token = auth[7:].strip() if auth.startswith('Bearer ') else ''
    if not token or not get_user_from_access_token(token):
        return jsonify({'error': 'unauthorized'}), 401
    try:
        rows = (get_admin_client().table('gsfe_contracts')
                .select('name,status,clock_ends_at')
                .eq('contract_id', contract_id).limit(1).execute().data) or []
        row = rows[0] if rows else None
        ends = row and row.get('clock_ends_at')
        if not ends or row['status'] != 'open':
            return jsonify({'error': 'no clock running'}), 404
        if datetime.fromisoformat(ends.replace('Z', '+00:00')) <= datetime.now(timezone.utc):
            return jsonify({'error': 'clock has ended'}), 404

        at = request.args.get('at', '30')
        lines = LINES.get(int(at) if at.isdigit() else 0)
        if not lines:
            return jsonify({'error': 'at must be 30 or 10'}), 400
        key = (contract_id, ends, at)
        with _lock:     # simultaneous requests wait for the first one's clip
            clip = _clips.get(key)
            if clip is None:
                line = lines[sum(map(ord, ends)) % len(lines)]
                text = line.format(name=(row['name'] or 'this market')[:60])
                clip = {
                    'text': text,
                    'audio_b64': base64.b64encode(_synthesise(text)).decode('ascii'),
                    'audio_mime': 'audio/mpeg',
                }
                _clips[key] = clip
                while len(_clips) > MAX_CLIPS:
                    _clips.popitem(last=False)
        return jsonify(clip), 200
    except Exception:
        logging.exception('gsfe clock_voice error')
        return jsonify({'error': 'voice unavailable'}), 503
