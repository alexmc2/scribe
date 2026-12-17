import { useEffect, useRef, useState } from 'react';
import { Download, Pause, Play, Volume2, VolumeX } from 'lucide-react';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from './components/ui/popover.js';
import { Slider } from './components/ui/slider.js';
import { offset } from './format.js';

export function Player({ src, label }: { src: string; label: string }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [failed, setFailed] = useState(false);

  // A detached audio element can keep playing after Clear or a replacement.
  useEffect(() => {
    const media = audio.current;
    return () => media?.pause();
  }, []);

  function toggle() {
    const media = audio.current;
    if (!media) return;
    if (media.paused)
      void media.play().catch((error) => {
        if (error.name !== 'AbortError') setFailed(true);
      });
    else media.pause();
  }
  if (failed) return <p role="alert">This browser can’t play this audio.</p>;
  return (
    <div className="player" role="group" aria-label={label}>
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onDurationChange={(e) => {
          if (Number.isFinite(e.currentTarget.duration))
            setDuration(e.currentTarget.duration);
        }}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onPlaying={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onError={() => setFailed(true)}
      />
      <button
        type="button"
        className="icon-button play"
        disabled={!duration}
        aria-label={(playing ? 'Pause ' : 'Play ') + label}
        onClick={toggle}
      >
        {playing ? (
          <Pause size={15} fill="currentColor" />
        ) : (
          <Play size={15} fill="currentColor" />
        )}
      </button>
      <Slider
        label={'Seek ' + label}
        thumbAlignment="center"
        value={time}
        valueText={offset(time)}
        step={0.1}
        max={duration || 1}
        disabled={!duration}
        onValueChange={(t) => {
          if (audio.current) audio.current.currentTime = t;
          setTime(t);
        }}
      />
      <span className="player-time">
        {offset(time)} / {offset(duration)}
      </span>
      <Popover>
        <PopoverTrigger
          className="icon-button"
          aria-label={'Playback settings for ' + label}
        >
          {volume ? <Volume2 size={17} /> : <VolumeX size={17} />}
        </PopoverTrigger>
        <PopoverContent align="end" className="playback-settings">
          <PopoverTitle>Playback</PopoverTitle>
          <div className="book-row">
            Volume <span>{Math.round(volume * 100)}%</span>
          </div>
          <Slider
            label="Volume"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            valueText={Math.round(volume * 100) + '%'}
            onValueChange={(v) => {
              if (audio.current) audio.current.volume = v;
              setVolume(v);
            }}
          />
          <div className="book-row">
            Speed <span>{speed.toFixed(2)}×</span>
          </div>
          <Slider
            label="Playback speed"
            min={0.5}
            max={2}
            step={0.05}
            value={speed}
            valueText={speed + '×'}
            onValueChange={(v) => {
              if (audio.current) audio.current.playbackRate = v;
              setSpeed(v);
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function ReadingPlayer({
  id,
  url,
  title,
  preview,
}: {
  id: string;
  url: string;
  title: string;
  preview: boolean;
}) {
  const label = preview ? 'Opening preview' : title;
  return (
    <section className="book-player" id={'reading-' + id}>
      <h3>{label}</h3>
      <Player src={url + '.wav'} label={label} />
      {!preview && (
        <div className="book-buttons">
          {['mp3', 'm4a', 'wav'].map((ext) => (
            <a
              key={ext}
              className="button small"
              aria-label={'Download ' + ext.toUpperCase()}
              href={url + '.' + ext + '?download=1'}
              download
            >
              <Download size={15} />
              {ext.toUpperCase()}
            </a>
          ))}
        </div>
      )}
    </section>
  );
}
