# yt-voice
Synthesize voiceover with tts_synth (local endpoint). Store the audio path.

## Any voice, any mood
- One narrator: `tts_synth {text, gender: male|female, age: child|young|adult|elder, emotion, intensity}`.
  Emotions: happy, excited, playful, sad, crying, angry, shouting, scared, whisper, calm, serious, tired, romantic, sarcastic, curious, proud, narrator.
- Change the feeling mid-speech with inline tags: `[calm] Morning came. [scared] Then a noise! [pause:0.8] [happy:0.6] It was the cat.`
  `expressive: true` guesses an emotion for every sentence from its words and punctuation.
- Several characters: `tts_dialogue {lines:[{speaker,text,emotion?}], cast:{dadu:{gender:"male",age:"elder"}, khuku:{gender:"female",age:"child"}}}`
  gives one file plus start/end per line (use them to cut scenes and captions). Two characters of the same gender and age get different voices.
- Say honestly what it is: neural text-to-speech shaped for age and mood, not a recorded actor. Laughs, sobs and breaths are not produced.

## Music that fits the mood
- `music_generate {mood | text, seconds}` composes original royalty-free music locally (no API key).
  Moods: happy, sad, calm, romantic, epic, tense, mysterious, scary, playful, energetic, inspiring, nostalgic.
- `sections:[{mood,seconds}]` changes the music with the story. `tts_synth` / `tts_dialogue` with `music:"auto"` build it from the emotions of the lines and also return a mixed file.
- Auto-Forge generates music by itself when the music folder is empty (`music.generate`, `music.mood` in Settings).
