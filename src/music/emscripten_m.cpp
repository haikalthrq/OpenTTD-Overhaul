/*
 * This file is part of OpenTTD.
 * OpenTTD is free software; you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, version 2.
 * OpenTTD is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU General Public License for more details. You should have received a copy of the GNU General Public License along with OpenTTD. If not, see <https://www.gnu.org/licenses/old-licenses/gpl-2.0>.
 */

/** @file emscripten_m.cpp Emscripten Web Audio music driver. */

#include "../stdafx.h"

#ifdef __EMSCRIPTEN__

#include "emscripten_m.h"
#include "../base_media_music.h"

#include <emscripten.h>
#include "../safeguards.h"

std::optional<std::string_view> MusicDriver_Emscripten::Start(const StringList &)
{
	this->playing = false;
	return std::nullopt;
}

void MusicDriver_Emscripten::Stop()
{
	this->StopSong();
}

void MusicDriver_Emscripten::PlaySong(const MusicSongInfo &song)
{
	this->playing = true;
	EM_ASM({
		if (typeof window !== 'undefined' && window.openttdMusic && typeof window.openttdMusic.playSong === 'function') {
			window.openttdMusic.playSong(UTF8ToString($0), UTF8ToString($1), $2 !== 0);
		}
	}, song.filename.c_str(), song.songname.c_str(), song.loop ? 1 : 0);
}

void MusicDriver_Emscripten::StopSong()
{
	this->playing = false;
	EM_ASM({
		if (typeof window !== 'undefined' && window.openttdMusic && typeof window.openttdMusic.stopSong === 'function') {
			window.openttdMusic.stopSong();
		}
	});
}

bool MusicDriver_Emscripten::IsSongPlaying()
{
	return EM_ASM_INT({ return (typeof window !== 'undefined' && window.openttdMusic && typeof window.openttdMusic.isSongPlaying === 'function' && window.openttdMusic.isSongPlaying()) ? 1 : 0; }) != 0;
}

void MusicDriver_Emscripten::SetVolume(uint8_t vol)
{
	EM_ASM({
		if (typeof window !== 'undefined' && window.openttdMusic && typeof window.openttdMusic.setVolume === 'function') {
			window.openttdMusic.setVolume($0);
		}
	}, static_cast<int>(vol));
}

class FMusicDriver_Emscripten : public DriverFactoryBase {
public:
	FMusicDriver_Emscripten() : DriverFactoryBase(Driver::Type::Music, 10, "emscripten", "Emscripten Web Audio Music Driver") {}
	std::unique_ptr<Driver> CreateInstance() const override { return std::make_unique<MusicDriver_Emscripten>(); }
};

static FMusicDriver_Emscripten iFMusicDriver_Emscripten;

#endif /* __EMSCRIPTEN__ */
