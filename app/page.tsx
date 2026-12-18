'use client';

import { useEffect } from 'react';
import { MARKUP } from './markup';

// The app is the original vanilla JS (lib/pedal.js) driving a canvas and plain DOM elements by id.
// React only renders the static markup once; start() wires everything up after mount.
export default function Page() {
  useEffect(() => {
    import('../lib/pedal').then(m => m.start());
  }, []);
  return <div style={{ display: 'contents' }} dangerouslySetInnerHTML={{ __html: MARKUP }} />;
}
