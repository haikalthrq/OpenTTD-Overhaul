/*
 * This file is part of OpenTTD.
 * OpenTTD is free software; you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, version 2.
 * OpenTTD is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU General Public License for more details. You should have received a copy of the GNU General Public License along with OpenTTD. If not, see <https://www.gnu.org/licenses/old-licenses/gpl-2.0>.
 */

/** @file emscripten_m.h Emscripten Web Audio music driver. */

#ifndef MUSIC_EMSCRIPTEN_M_H
#define MUSIC_EMSCRIPTEN_M_H

#ifdef __EMSCRIPTEN__

#include "music_driver.hpp"

/** Music driver that delegates playback to the browser. */
class MusicDriver_Emscripten : public MusicDriver {
public:
	std::optional<std::string_view> Start(const StringList &parm) override;
	void Stop() override;
	void PlaySong(const MusicSongInfo &song) override;
	void StopSong() override;
	bool IsSongPlaying() override;
	void SetVolume(uint8_t vol) override;
	std::string_view GetName() const override { return "emscripten"; }

private:
	bool playing = false;
};

#endif /* __EMSCRIPTEN__ */

#endif /* MUSIC_EMSCRIPTEN_M_H */
