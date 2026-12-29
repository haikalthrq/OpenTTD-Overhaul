#include "../stdafx.h"

#ifdef __EMSCRIPTEN__

#include "network.h"
#include "network_content.h"
#include "network_func.h"
#include "network_internal.h"

#include "../fileio_func.h"
#include "../newgrf.h"
#include "../newgrf_config.h"
#include "../newgrf_type.h"
#include "../openttd.h"
#include "../settings_type.h"
#include "../window_func.h"
#include "../window_type.h"
#include "../3rdparty/nlohmann/json.hpp"

#include <algorithm>
#include <cctype>
#include <cstdint>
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

int CDECL em_openttd_connect_game(const char *connection_string, const char *client_name, const char *server_password)
{
	if (connection_string == nullptr || *connection_string == '\0') return 0;
	if (!em_openttd_ensure_client_name(client_name)) return 0;
	NetworkAddServer(connection_string, false, true);
	return NetworkClientConnectGame(connection_string, COMPANY_NEW_COMPANY, server_password != nullptr ? server_password : "", "") ? 1 : 0;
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
