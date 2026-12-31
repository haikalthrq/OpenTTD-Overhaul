#include "../stdafx.h"

#ifdef __EMSCRIPTEN__

#include "network.h"
#include "network_content.h"
#include "network_func.h"
#include "network_internal.h"

#include "../fileio_func.h"
#include "../company_base.h"
#include "../company_cmd.h"
#include "../company_func.h"
#include "../command_func.h"
#include "../map_func.h"
#include "../newgrf.h"
#include "../newgrf_config.h"
#include "../newgrf_type.h"
#include "../openttd.h"
#include "../station_base.h"
#include "../settings_type.h"
#include "../strings_func.h"
#include "../table/strings.h"
#include "../sound/sound_driver.hpp"
#include "../sound/sdl_s.h"
#include "../sound_func.h"
#include "../base_media_sounds.h"
#include "../base_media_music.h"
#include "../music/music_driver.hpp"
#include "../settings_gui.h"
#include "../base_media_func.h"
#include "../window_func.h"
#include "../window_gui.h"
#include "../window_type.h"
#include "../gfx_func.h"
#include "../zoom_type.h"
#include "../viewport_func.h"
#include "../tilehighlight_func.h"
#include "../widget_type.h"
#include "../3rdparty/nlohmann/json.hpp"

#include <algorithm>
#include <bit>
#include <charconv>
#include <cctype>
#include <cstdint>
#include <cstdlib>
#include <emscripten.h>
#include <string>
#include <string_view>

namespace {

using nlohmann::json;

struct BridgeNewGRFScanCallback final : NewGRFScanCallback {
	bool scan_in_progress = false;

	void OnNewGRFsScanned() override
	{
		this->scan_in_progress = false;
	}

	bool IsCompleted() const
	{
		return _newgrf_scan_generation > 0;
	}
};

struct RequestedGrfKey {
	uint32_t unique_id;
	MD5Hash md5sum;
};

struct BridgeContentCallback final : ContentCallback {
	bool connected = false;
	bool disconnected = false;
	bool cancelled = false;
	bool lookup_active = false;
	bool download_active = false;
	uint64_t download_generation = 0;
	uint lookup_requested_count = 0;
	uint lookup_received = 0;
	uint total_files = 0;
	uint files_completed = 0;
	uint64_t total_bytes = 0;
	uint64_t bytes_downloaded = 0;
	std::string last_error;
	std::vector<RequestedGrfKey> requested_grfs;

	bool MatchesRequested(const ContentInfo &ci) const
	{
		if (ci.type != ContentType::NewGRF) return false;
		return std::ranges::any_of(this->requested_grfs, [&ci](const RequestedGrfKey &key) {
			return key.unique_id == ci.unique_id && key.md5sum == ci.md5sum;
		});
	}

	uint CountUnresolvedDependencies() const
	{
		const auto &info = _network_content_client.Info();
		std::vector<const ContentInfo *> pending;
		for (const ContentInfo &ci : info) {
			if ((ci.IsSelected() || this->MatchesRequested(ci)) && ci.IsValid() && ci.state != ContentInfo::State::DoesNotExist && ci.state != ContentInfo::State::Invalid) pending.push_back(&ci);
		}
		std::vector<ContentID> visited;
		std::vector<ContentID> unresolved;
		while (!pending.empty()) {
			const ContentInfo *ci = pending.back();
			pending.pop_back();
			if (std::ranges::find(visited, ci->id) != visited.end()) continue;
			visited.push_back(ci->id);
			for (ContentID dep : ci->dependencies) {
				auto found = std::ranges::find_if(info, [dep](const ContentInfo &candidate) {
					return candidate.id == dep && candidate.IsValid() && candidate.state != ContentInfo::State::DoesNotExist && candidate.state != ContentInfo::State::Invalid;
				});
				if (found == info.end()) {
					if (std::ranges::find(unresolved, dep) == unresolved.end()) unresolved.push_back(dep);
				} else {
					pending.push_back(&*found);
				}
			}
		}
		return static_cast<uint>(unresolved.size());
	}

	uint CountMatchedRequested() const
	{
		const auto &info = _network_content_client.Info();
		return static_cast<uint>(std::ranges::count_if(this->requested_grfs, [&info](const RequestedGrfKey &key) {
			return std::ranges::any_of(info, [&key](const ContentInfo &ci) {
				return ci.type == ContentType::NewGRF && ci.unique_id == key.unique_id && ci.md5sum == key.md5sum && ci.state != ContentInfo::State::DoesNotExist && ci.state != ContentInfo::State::Invalid;
			});
		}));
	}

	void OnConnect(bool success) override
	{
		this->connected = success;
		this->disconnected = false;
		if (!success) {
			this->lookup_active = false;
			this->download_active = false;
			this->last_error = "Could not connect to the content service";
		}
	}

	void OnDisconnect() override
	{
		this->disconnected = true;
		this->connected = false;
		this->lookup_active = false;
		if (this->download_active) {
			this->download_active = false;
			if (!this->cancelled && this->files_completed < this->total_files && this->last_error.empty()) {
				this->last_error = "Disconnected from the content service";
			}
		}
	}

	void OnReceiveContentInfo(const ContentInfo &ci) override
	{
		this->lookup_received++;
		if (this->MatchesRequested(ci) && ci.IsValid() && ci.state != ContentInfo::State::AlreadyHere && ci.state != ContentInfo::State::DoesNotExist && ci.state != ContentInfo::State::Invalid) {
			_network_content_client.Select(ci.id);
			_network_content_client.RequestQueuedContentInfo();
		}
		if (this->CountMatchedRequested() >= this->requested_grfs.size() && this->CountUnresolvedDependencies() == 0) this->lookup_active = false;
	}

	void OnDownloadProgress(const ContentInfo &, int64_t bytes) override
	{
		if (bytes > 0) this->bytes_downloaded += static_cast<uint64_t>(bytes);
		if (bytes < 0) this->last_error = "Content download failed";
	}

	void OnDownloadComplete(ContentID) override
	{
		this->files_completed++;
		if (this->files_completed >= this->total_files) this->download_active = false;
	}
};

BridgeNewGRFScanCallback g_scan_callback;
BridgeContentCallback g_content_callback;
bool g_content_callback_registered = false;
std::string g_local_newgrfs_json;
std::string g_network_status_json;
std::string g_content_download_json;
std::string g_content_status_json;
std::string g_audio_status_json;
static std::string g_music_status_json;
static std::string g_world_view_json;
static std::string g_company_reserve_json;

void AddContentCallbackOnce()
{
	if (g_content_callback_registered) return;
	_network_content_client.AddCallback(&g_content_callback);
	g_content_callback_registered = true;
}

json GetLocalNewGRFs()
{
	json grfs = json::array();
	for (const auto &config : _all_grfs) {
		if (config->flags.Test(GRFConfigFlag::System) || config->ident.grfid.Empty()) continue;
		grfs.push_back({
			{"grfid", FormatArrayAsHex(config->ident.grfid, false)},
			{"engine_md5", FormatArrayAsHex(config->ident.md5sum, false)},
			{"name", config->GetName()},
			{"filename", config->filename},
			{"full_filename", config->full_filename},
			{"version", config->version},
			{"min_loadable_version", config->min_loadable_version},
			{"invalid", config->flags.Test(GRFConfigFlag::Invalid)},
		});
	}
	return {
		{"scan_completed", g_scan_callback.IsCompleted()},
		{"scan_in_progress", g_scan_callback.scan_in_progress},
		{"scan_generation", _newgrf_scan_generation},
		{"grfs", std::move(grfs)},
	};
}

std::string TruncateValidUtf8(std::string_view input, size_t limit)
{
	std::string output;
	output.reserve(std::min(input.size(), limit));
	for (size_t i = 0; i < input.size() && output.size() < limit;) {
		const uint8_t lead = static_cast<uint8_t>(input[i]);
		size_t length = lead < 0x80 ? 1 : (lead >= 0xC2 && lead <= 0xDF ? 2 : (lead >= 0xE0 && lead <= 0xEF ? 3 : (lead >= 0xF0 && lead <= 0xF4 ? 4 : 0)));
		if (length == 0 || i + length > input.size()) { i++; continue; }
		bool valid = true;
		for (size_t j = 1; j < length; j++) if ((static_cast<uint8_t>(input[i + j]) & 0xC0) != 0x80) valid = false;
		if (length == 3 && ((lead == 0xE0 && static_cast<uint8_t>(input[i + 1]) < 0xA0) || (lead == 0xED && static_cast<uint8_t>(input[i + 1]) >= 0xA0))) valid = false;
		if (length == 4 && ((lead == 0xF0 && static_cast<uint8_t>(input[i + 1]) < 0x90) || (lead == 0xF4 && static_cast<uint8_t>(input[i + 1]) >= 0x90))) valid = false;
		if (!valid) { i++; continue; }
		if (length == 1 && lead < 0x20) { i++; continue; }
		if (output.size() + length > limit) break;
		output.append(input.substr(i, length));
		i += length;
	}
	return output;
}

} // namespace

extern "C" {

const char *CDECL em_openttd_get_audio_status_json()
{
	SoundDriver *driver = SoundDriver::GetInstance();
	const SoundsSet *used_set = BaseSounds::GetUsedSet();
	bool opensfx_available = false;
	for (int i = 0; i < BaseSounds::GetNumSets(); i++) {
		const SoundsSet *set = BaseSounds::GetSet(i);
		if (set != nullptr && set->name == "OpenSFX") {
			opensfx_available = true;
			break;
		}
	}

	bool paused = false;
#ifdef WITH_SDL2
	if (driver != nullptr && driver->GetName() == "sdl") paused = static_cast<const SoundDriver_SDL *>(driver)->IsPaused();
#endif

	std::string sound_set = used_set != nullptr ? used_set->name : "";
	std::string sound_set_short;
	if (used_set != nullptr) {
		uint32_t shortname = std::byteswap(used_set->shortname);
		bool printable = true;
		for (int shift = 24; shift >= 0; shift -= 8) {
			char c = static_cast<char>((shortname >> shift) & 0xFF);
			if (c < 0x20 || c > 0x7E) printable = false;
			sound_set_short.push_back(c);
		}
		if (!printable) sound_set_short = fmt::format("{:08X}", shortname);
	}

	g_audio_status_json = json{
		{"driver", driver != nullptr ? driver->GetName() : std::string_view("none")},
		{"sound_set", sound_set},
		{"sound_set_short", sound_set_short},
		{"is_no_sound", used_set == nullptr || used_set->name == "NoSound"},
		{"opensfx_available", opensfx_available},
		{"paused", paused},
		{"scroll_mode", static_cast<int>(_settings_client.gui.scroll_mode)},
	}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_audio_status_json.c_str();
}

int CDECL em_openttd_activate_opensfx()
{
	TarScanner ts;
	for (const char *candidate : { "/home/web_user/.openttd/baseset/opensfx-1.0.3.tar", "/baseset/opensfx-1.0.3.tar" }) {
		if (FileExists(candidate)) {
			ts.AddFile(Subdirectory::Baseset, candidate);
		}
	}
	BaseSounds::FindSets();
	for (int i = 0; i < BaseSounds::GetNumSets(); i++) {
		const SoundsSet *set = BaseSounds::GetSet(i);
		if (set != nullptr && set->name == "OpenSFX") {
			ChangeSoundSet(i);
			return 1;
		}
	}
	return 0;
}

EMSCRIPTEN_KEEPALIVE const char *CDECL em_openttd_get_music_status_json()
{
	MusicDriver *driver = MusicDriver::GetInstance();
	const MusicSet *used_set = BaseMusic::GetUsedSet();
	bool openmsx_available = false;
	for (int i = 0; i < BaseMusic::GetNumSets(); i++) {
		const MusicSet *set = BaseMusic::GetSet(i);
		if (set != nullptr && set->name == "OpenMSX") {
			openmsx_available = true;
			break;
		}
	}

	std::string music_set = used_set != nullptr ? used_set->name : "";
	std::string music_set_short;
	if (used_set != nullptr) {
		uint32_t shortname = std::byteswap(used_set->shortname);
		bool printable = true;
		for (int shift = 24; shift >= 0; shift -= 8) {
			char c = static_cast<char>((shortname >> shift) & 0xFF);
			if (c < 0x20 || c > 0x7E) printable = false;
			music_set_short.push_back(c);
		}
		if (!printable) music_set_short = fmt::format("{:08X}", shortname);
	}

	g_music_status_json = json{
		{"driver", driver != nullptr ? driver->GetName() : std::string_view("none")},
		{"music_set", music_set},
		{"music_set_short", music_set_short},
		{"is_no_music", used_set == nullptr || used_set->name == "NoMusic"},
		{"openmsx_available", openmsx_available},
		{"volume", _settings_client.music.music_vol},
		{"playing", driver != nullptr && driver->IsSongPlaying()},
	}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_music_status_json.c_str();
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_activate_openmsx()
{
	static bool shuffle_default_applied = false;
	BaseMusic::FindSets();
	for (int i = 0; i < BaseMusic::GetNumSets(); i++) {
		const MusicSet *set = BaseMusic::GetSet(i);
		if (set != nullptr && set->name == "OpenMSX") {
			const MusicSet *used_set = BaseMusic::GetUsedSet();
			if (used_set == nullptr || used_set->name == "NoMusic") {
				if (!shuffle_default_applied) {
					if (BaseMusic::ini_set != "OpenMSX") _settings_client.music.shuffle = true;
					shuffle_default_applied = true;
				}
				ChangeMusicSet(i);
			} else if (used_set->name == "OpenMSX") {
				ChangeMusicSet(i);
			}
			return 1;
		}
	}
	return 0;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_is_text_input_active()
{
	return EditBoxInGlobalFocus() ? 1 : 0;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_send_text_input(const char *utf8)
{
	if (utf8 == nullptr || utf8[0] == '\0' || !EditBoxInGlobalFocus()) return 0;
	HandleTextInput(std::string_view(utf8));
	return 1;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_send_key(int action)
{
	if (!EditBoxInGlobalFocus()) return 0;

	uint keycode;
	switch (action) {
		case 1: keycode = WKC_BACKSPACE; break;
		case 2: keycode = WKC_RETURN; break;
		case 3: keycode = WKC_ESC; break;
		case 4: keycode = WKC_DELETE; break;
		default: return 0;
	}
	HandleKeypress(keycode, 0);
	return 1;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_get_touch_context(int x, int y)
{
	int context = 0;
	Window *w = FindWindowFromPt(x, y);
	if (w != nullptr && w->window_class == WindowClass::MainWindow && w->viewport != nullptr) {
		context |= 1;
	}
	if (w != nullptr && w->window_class != WindowClass::MainWindow && w->window_class != WindowClass::VehicleDepot && w->nested_root != nullptr) {
		NWidgetBase *nwid = w->nested_root->GetWidgetFromPos(x - w->left, y - w->top);
		bool over_scrollable = false;
		if (nwid != nullptr) {
			auto scrollbar = dynamic_cast<NWidgetScrollbar *>(nwid);
			if (scrollbar != nullptr && (nwid->type == NWID_VSCROLLBAR || nwid->type == NWID_HSCROLLBAR)) {
				over_scrollable = scrollbar->GetCount() > scrollbar->GetCapacity();
			} else {
				bool content_widget = nwid->type == WWT_MATRIX || nwid->type == WWT_PANEL || nwid->type == WWT_EMPTY || nwid->type == WWT_TEXT || nwid->type == NWID_MATRIX;
				bool interactive_widget = nwid->type == WWT_CAPTION || nwid->type == WWT_SHADEBOX || nwid->type == WWT_CLOSEBOX || nwid->type == WWT_STICKYBOX || nwid->type == WWT_DEFSIZEBOX || nwid->type == WWT_RESIZEBOX || nwid->type == WWT_PUSHBTN || nwid->type == WWT_PUSHTXTBTN || nwid->type == WWT_PUSHIMGBTN || nwid->type == WWT_IMGBTN || nwid->type == WWT_TEXTBTN || nwid->type == WWT_EDITBOX || nwid->type == WWT_DROPDOWN;
				if (content_widget && !interactive_widget) {
					for (const auto &entry : w->widget_lookup) {
						auto content_scrollbar = dynamic_cast<NWidgetScrollbar *>(entry.second);
						if (content_scrollbar != nullptr && content_scrollbar->GetCount() > content_scrollbar->GetCapacity()) {
							over_scrollable = true;
							break;
						}
					}
				}
			}
		}
		if (over_scrollable) context |= 2;
	}
	if (_thd.place_mode != HT_NONE) context |= 4;
	if (_thd.place_mode != HT_NONE && (_thd.place_mode & HT_VEHICLE) == 0) context |= 8;
	return context;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_cancel_place_tool()
{
	ResetObjectToPlace();
	return 1;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_set_gui_scale(int scale)
{
	static int _last_auto_gui_scale = -1;
	bool is_auto = scale < 0;
	if (is_auto) {
		if (_gui_scale_cfg != -1 && _gui_scale_cfg != _last_auto_gui_scale) return _gui_scale;
		scale = std::abs(scale);
	}
	if (GetMainWindow() == nullptr) return -1;

	int clamped = scale == 0 ? -1 : std::clamp(((std::clamp(scale, MIN_INTERFACE_SCALE, MAX_INTERFACE_SCALE) + 12) / 25) * 25, MIN_INTERFACE_SCALE, MAX_INTERFACE_SCALE);
	_gui_scale_cfg = clamped;
	_last_auto_gui_scale = is_auto ? clamped : -1;
	if (AdjustGUIZoom(AGZM_MANUAL)) ReInitAllWindows(true);
	return _gui_scale;
}

EMSCRIPTEN_KEEPALIVE int CDECL em_openttd_set_music_volume(int vol)
{
	int clamped = std::clamp(vol, 0, 127);
	_settings_client.music.music_vol = static_cast<uint8_t>(clamped);
	MusicDriver *driver = MusicDriver::GetInstance();
	if (driver != nullptr) driver->SetVolume(static_cast<uint8_t>(clamped));
	return 1;
}

int CDECL em_openttd_set_audio_paused(int paused)
{
	SoundDriver *driver = SoundDriver::GetInstance();
#ifdef WITH_SDL2
	if (driver != nullptr && driver->GetName() == "sdl") {
		static_cast<SoundDriver_SDL *>(driver)->SetPaused(paused != 0);
		return 1;
	}
	return 0;
#else
	(void)driver;
	(void)paused;
	return 0;
#endif
}

const char *CDECL em_openttd_get_world_view_json()
{
	if (_game_mode != GameMode::Normal) {
		g_world_view_json = json{
			{"in_game", false},
			{"world_key", ""},
			{"map_x", 0},
			{"map_y", 0},
			{"center_tile", 0},
			{"center_x", 0},
			{"center_y", 0},
			{"local_company", 255},
			{"stations", json::array()},
		}.dump();
		return g_world_view_json.c_str();
	}

	const std::string world_key = fmt::format("{:08x}-{:08x}-{}x{}", _settings_game.game_creation.generation_unique_id, _settings_game.game_creation.generation_seed, Map::SizeX(), Map::SizeY());
	TileIndex center_tile = TileXY(Map::SizeX() / 2, Map::SizeY() / 2);
	Window *w = GetMainWindow();
	if (w != nullptr && w->viewport != nullptr) {
		int vx = w->viewport->scrollpos_x + w->viewport->virtual_width / 2;
		int vy = w->viewport->scrollpos_y + w->viewport->virtual_height / 2;
		Point pt = InverseRemapCoords2(vx, vy, true);
		int clamped_x = std::clamp<int>(pt.x, 0, static_cast<int>(Map::MaxX()) * static_cast<int>(TILE_SIZE));
		int clamped_y = std::clamp<int>(pt.y, 0, static_cast<int>(Map::MaxY()) * static_cast<int>(TILE_SIZE));
		center_tile = TileVirtXY(static_cast<uint>(clamped_x), static_cast<uint>(clamped_y));
	}

	json stations = json::array();
	for (const Station *st : Station::Iterate()) {
		if (!IsValidTile(st->xy)) continue;
		stations.push_back({
			{"id", st->index.base()},
			{"name", GetString(STR_STATION_NAME, st->index)},
			{"owner", st->owner.base()},
			{"tile", st->xy.base()},
			{"x", TileX(st->xy)},
			{"y", TileY(st->xy)},
		});
		if (stations.size() >= 200) break;
	}

	g_world_view_json = json{
		{"in_game", true},
		{"world_key", world_key},
		{"map_x", Map::SizeX()},
		{"map_y", Map::SizeY()},
		{"center_tile", center_tile.base()},
		{"center_x", TileX(center_tile)},
		{"center_y", TileY(center_tile)},
		{"local_company", _local_company.base()},
		{"stations", std::move(stations)},
	}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_world_view_json.c_str();
}

const char *CDECL em_openttd_get_company_reserve_json()
{
	const bool in_game = _game_mode == GameMode::Normal;
	const Company *c = in_game ? Company::GetIfValid(_local_company) : nullptr;
	int64_t spendable = c != nullptr && c->money > c->cash_reserve ? std::max<int64_t>(0, static_cast<int64_t>(c->money - c->cash_reserve)) : 0;
	g_company_reserve_json = json{
		{"in_game", in_game},
		{"has_company", c != nullptr},
		{"company_id", _local_company.base()},
		{"money", c != nullptr ? static_cast<int64_t>(c->money) : 0},
		{"cash_reserve", c != nullptr ? static_cast<int64_t>(c->cash_reserve) : 0},
		{"spendable", spendable},
		{"max_reserve", static_cast<int64_t>(MAX_COMPANY_CASH_RESERVE)},
	}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_company_reserve_json.c_str();
}

int CDECL em_openttd_set_company_reserve(const char *amount_str)
{
	if (_game_mode != GameMode::Normal || !Company::IsValidID(_local_company) || amount_str == nullptr) return 0;
	std::string_view amount_text(amount_str);
	if (amount_text.empty() || amount_text.front() == '-') return 0;
	int64_t amount = 0;
	auto [ptr, ec] = std::from_chars(amount_text.data(), amount_text.data() + amount_text.size(), amount, 10);
	if (ec != std::errc{} || ptr != amount_text.data() + amount_text.size() || amount < 0 || amount > MAX_COMPANY_CASH_RESERVE.base()) return 0;
	return Command<Commands::SetCompanyReserve>::Post(STR_NULL, Money{amount}) ? 1 : 0;
}

int CDECL em_openttd_scroll_to_tile(uint32_t tile_raw)
{
	if (_game_mode != GameMode::Normal || tile_raw >= Map::Size()) return 0;
	ScrollMainWindowToTile(TileIndex(tile_raw), false);
	return 1;
}

const char *CDECL em_openttd_get_local_newgrfs_json()
{
	g_local_newgrfs_json = GetLocalNewGRFs().dump(-1, ' ', false, json::error_handler_t::replace);
	return g_local_newgrfs_json.c_str();
}

int CDECL em_openttd_rescan_newgrfs()
{
	if (g_scan_callback.scan_in_progress) return 0;
	g_scan_callback.scan_in_progress = true;
	if (!RequestNewGRFScan(&g_scan_callback)) {
		g_scan_callback.scan_in_progress = false;
		return 0;
	}
	return 1;
}

int CDECL em_openttd_ensure_client_name(const char *preferred_name)
{
	if (preferred_name != nullptr) {
		std::string_view name(preferred_name);
		auto is_space = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v'; };
		while (!name.empty() && is_space(name.front())) name.remove_prefix(1);
		while (!name.empty() && is_space(name.back())) name.remove_suffix(1);
		if (!name.empty()) {
			std::string cleaned = TruncateValidUtf8(name, NETWORK_CLIENT_NAME_LENGTH - 1);
			if (!cleaned.empty()) _settings_client.network.client_name = std::move(cleaned);
		}
	}
	auto &client_name = _settings_client.network.client_name;
	std::string_view stored_name(client_name);
	auto is_space = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v'; };
	while (!stored_name.empty() && is_space(stored_name.front())) stored_name.remove_prefix(1);
	while (!stored_name.empty() && is_space(stored_name.back())) stored_name.remove_suffix(1);
	client_name = TruncateValidUtf8(stored_name, NETWORK_CLIENT_NAME_LENGTH - 1);
	if (client_name.empty()) client_name = "WebPlayer";
	return NetworkValidateOurClientName() ? 1 : 0;
}

int CDECL em_openttd_connect_game_as(const char *host, int port, int company_id);

int CDECL em_openttd_connect_game(const char *connection_string, const char *client_name, const char *server_password)
{
	if (connection_string == nullptr || *connection_string == '\0') return 0;
	if (!em_openttd_ensure_client_name(client_name)) return 0;
	if (server_password == nullptr || *server_password == '\0') {
		uint16_t port = _settings_client.network.server_port;
		CompanyID company = COMPANY_NEW_COMPANY;
		std::string host(ParseFullConnectionString(connection_string, port, &company));
		if (!host.empty()) return em_openttd_connect_game_as(host.c_str(), port, company.base());
	}
	NetworkAddServer(connection_string, false, true);
	return NetworkClientConnectGame(connection_string, COMPANY_NEW_COMPANY, server_password != nullptr ? server_password : "", "") ? 1 : 0;
}

int CDECL em_openttd_connect_game_as(const char *host, int port, int company_id)
{
	if (host == nullptr || *host == '\0' || port < 1 || port > 65535) return 0;
	uint8_t resolved = COMPANY_NEW_COMPANY.base();
	if (company_id == COMPANY_SPECTATOR.base() || company_id == COMPANY_NEW_COMPANY.base() || (company_id >= 0 && company_id < MAX_COMPANIES)) resolved = static_cast<uint8_t>(company_id);
	std::string connection_string;
	std::string_view host_view(host);
	if (host_view.starts_with('[') && host_view.ends_with(']')) connection_string = host;
	else if (host_view.find(':') != std::string_view::npos) connection_string = std::string("[") + host + "]";
	else connection_string = host;
	connection_string += ":";
	connection_string += std::to_string(port);
	NetworkAddServer(connection_string, false, true);
	return NetworkClientConnectGame(connection_string, CompanyID(resolved)) ? 1 : 0;
}

const char *CDECL em_openttd_get_network_status_json()
{
	json active = json::array();
	for (const auto &config : _grfconfig) {
		if (config->flags.Test(GRFConfigFlag::System) || config->ident.grfid.Empty()) continue;
		active.push_back({
			{"grfid", FormatArrayAsHex(config->ident.grfid, false)},
			{"engine_md5", FormatArrayAsHex(config->ident.md5sum, false)},
			{"params", config->param},
			{"name", config->GetName()},
			{"version", config->version},
		});
	}
	g_network_status_json = json{
		{"game_mode", to_underlying(_game_mode)},
		{"networking", _networking},
		{"network_available", _network_available},
		{"join_status", to_underlying(_network_join_status)},
		{"client_name", _settings_client.network.client_name},
		{"own_client_id", to_underlying(_network_own_client_id)},
		{"scan_completed", g_scan_callback.IsCompleted()},
		{"scan_in_progress", g_scan_callback.scan_in_progress},
		{"scan_generation", _newgrf_scan_generation},
		{"active_newgrfs", std::move(active)},
	}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_network_status_json.c_str();
}

int CDECL em_openttd_content_lookup_newgrfs(const char *items_json)
{
	try {
		if (items_json == nullptr) return 0;
		json input = json::parse(items_json, nullptr, false);
		if (input.is_discarded() || !input.is_array() || input.empty()) return 0;

		ContentVector content;
		std::vector<RequestedGrfKey> requested;
		content.reserve(input.size());
		for (const auto &item : input) {
			if (!item.is_object() || !item.contains("grfid") || !item["grfid"].is_string() ||
					!item.contains("engine_md5") || !item["engine_md5"].is_string()) return 0;
			GrfID grfid;
			MD5Hash md5sum{};
			const std::string grfid_hex = item["grfid"].get<std::string>();
			const std::string md5_hex = item["engine_md5"].get<std::string>();
			if (!ConvertHexToBytes(grfid_hex, grfid) || !ConvertHexToBytes(md5_hex, md5sum) || grfid.Empty() || grfid == INVALID_GRFID ||
					std::all_of(md5sum.begin(), md5sum.end(), [](uint8_t b) { return b == 0; })) return 0;
			auto ci = std::make_unique<ContentInfo>();
			ci->type = ContentType::NewGRF;
			ci->state = ContentInfo::State::DoesNotExist;
			ci->unique_id = std::byteswap(FlattenNewGRFLabel(grfid));
			ci->md5sum = md5sum;
			requested.push_back({ci->unique_id, md5sum});
			content.push_back(std::move(ci));
		}

		AddContentCallbackOnce();
		if (g_content_callback.download_active) return 0;
		CloseWindowById(WindowClass::Network, NetworkWindowNumber::ContentList);
		CloseWindowById(WindowClass::NetworkStatus, NetworkStatusWindowNumber::ContentDownload);
		_network_content_client.Clear();
		g_content_callback.disconnected = false;
		g_content_callback.cancelled = false;
		g_content_callback.lookup_active = true;
		g_content_callback.download_active = false;
		g_content_callback.lookup_requested_count++;
		g_content_callback.lookup_received = 0;
		g_content_callback.total_files = 0;
		g_content_callback.files_completed = 0;
		g_content_callback.total_bytes = 0;
		g_content_callback.bytes_downloaded = 0;
		g_content_callback.last_error.clear();
		g_content_callback.requested_grfs = std::move(requested);
		_network_content_client.RequestContentList(&content, true);
		return 1;
	} catch (...) {
		g_content_callback.last_error = "Invalid NewGRF content lookup request";
		return 0;
	}
}

const char *CDECL em_openttd_content_download_selected(int use_fallback)
{
	AddContentCallbackOnce();
	if (g_content_callback.download_active) {
		g_content_download_json = json{{"started", false}, {"files", 0}, {"bytes", 0}, {"error", "download_already_active"}}.dump(-1, ' ', false, json::error_handler_t::replace);
		return g_content_download_json.c_str();
	}
	if (g_content_callback.lookup_active) {
		g_content_download_json = json{{"started", false}, {"files", 0}, {"bytes", 0}, {"error", "lookup_still_active"}}.dump(-1, ' ', false, json::error_handler_t::replace);
		return g_content_download_json.c_str();
	}
	_network_content_client.UnselectAll();
	for (const ContentInfo &ci : _network_content_client.Info()) {
		if (g_content_callback.MatchesRequested(ci) && ci.IsValid() && ci.state != ContentInfo::State::AlreadyHere && ci.state != ContentInfo::State::DoesNotExist && ci.state != ContentInfo::State::Invalid) {
			_network_content_client.Select(ci.id);
		}
	}
	uint unresolved = g_content_callback.CountUnresolvedDependencies();
	if (unresolved > 0) {
		_network_content_client.RequestQueuedContentInfo();
		g_content_download_json = json{{"started", false}, {"files", 0}, {"bytes", 0}, {"pending_dependencies", unresolved}, {"error", "dependencies_unresolved"}}.dump(-1, ' ', false, json::error_handler_t::replace);
		return g_content_download_json.c_str();
	}
	uint files = 0;
	uint64_t bytes = 0;
	g_content_callback.disconnected = false;
	g_content_callback.cancelled = false;
	g_content_callback.last_error.clear();
	_network_content_client.DownloadSelectedContent(files, bytes, use_fallback != 0);
	g_content_callback.total_files = files;
	g_content_callback.files_completed = 0;
	g_content_callback.total_bytes = bytes;
	g_content_callback.bytes_downloaded = 0;
	if (files != 0) g_content_callback.download_generation++;
	g_content_callback.download_active = (files != 0 && !g_content_callback.disconnected && g_content_callback.last_error.empty());
	g_content_download_json = json{{"started", files != 0}, {"files", files}, {"bytes", bytes}, {"download_generation", g_content_callback.download_generation}}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_content_download_json.c_str();
}

int CDECL em_openttd_content_cancel()
{
	AddContentCallbackOnce();
	g_content_callback.cancelled = true;
	g_content_callback.download_active = false;
	g_content_callback.lookup_active = false;
	_network_content_client.Cancel();
	return 1;
}

const char *CDECL em_openttd_content_get_status_json()
{
	json items = json::array();
	for (const ContentInfo &ci : _network_content_client.Info()) {
		const GrfID grfid = UnflattenNewGRFLabel<GrfID>(std::byteswap(ci.unique_id));
		json dependencies = json::array();
		for (ContentID dependency : ci.dependencies) dependencies.push_back(dependency);
		items.push_back({
			{"id", ci.id},
			{"type", to_underlying(ci.type)},
			{"grfid", FormatArrayAsHex(grfid, false)},
			{"engine_md5", FormatArrayAsHex(ci.md5sum, false)},
			{"name", ci.name},
			{"filename", ci.filename},
			{"version", ci.version},
			{"filesize", ci.filesize},
			{"state", to_underlying(ci.state)},
			{"selected", ci.IsSelected()},
			{"dependencies", std::move(dependencies)},
		});
	}
	g_content_status_json = json{
		{"connected", g_content_callback.connected},
		{"disconnected", g_content_callback.disconnected},
		{"cancelled", g_content_callback.cancelled},
		{"lookup_active", g_content_callback.lookup_active},
		{"download_active", g_content_callback.download_active},
		{"download_generation", g_content_callback.download_generation},
		{"lookup_requested", g_content_callback.lookup_requested_count > 0},
		{"lookup_requested_count", g_content_callback.lookup_requested_count},
		{"lookup_received", g_content_callback.lookup_received},
		{"lookup_matched_count", g_content_callback.CountMatchedRequested()},
		{"requested_count", g_content_callback.requested_grfs.size()},
		{"unresolved_dependencies", g_content_callback.CountUnresolvedDependencies()},
		{"total_files", g_content_callback.total_files},
		{"files_completed", g_content_callback.files_completed},
		{"total_bytes", g_content_callback.total_bytes},
		{"bytes_downloaded", g_content_callback.bytes_downloaded},
		{"last_error", g_content_callback.last_error},
		{"items", std::move(items)},
	}.dump(-1, ' ', false, json::error_handler_t::replace);
	return g_content_status_json.c_str();
}

} // extern "C"

#endif /* __EMSCRIPTEN__ */
