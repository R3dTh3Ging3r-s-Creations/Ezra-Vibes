/** In-tab signal only; the receiver checks the current verified member. */
export const audiobookSaveFailureEvent = 'audiobook-save-failure';
export interface AudiobookSaveFailure { profileId: string; bookId: string; message: string }
export function notifyAudiobookSaveFailure(failure: AudiobookSaveFailure): void {
  window.dispatchEvent(new CustomEvent(audiobookSaveFailureEvent, { detail: failure }));
}
