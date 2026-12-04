local DataStorage = require("datastorage")
local DocSettings = require("docsettings")
local lfs = require("libs/libkoreader-lfs")
local plugin_dir = debug.getinfo(1, "S").source:sub(2):match("^(.*)/")
local Annotations = dofile(plugin_dir .. "/annotations.lua")
local Library = {}

-- Do not use ReadHistory:reload or DocSettings:open: they can remove invalid files.
local function readTable(path)
    local chunk, err
    if setfenv then
        chunk, err = loadfile(path)
        if chunk then setfenv(chunk, {}) end
    else
        chunk, err = loadfile(path, "t", {})
    end
    assert(chunk, err)
    local data = chunk()
    assert(type(data) == "table", "Invalid saved metadata")
    return data
end

function Library.each(current, hash, upload, skipped)
    local history_path = DataStorage:getDataDir() .. "/history.lua"
    if not lfs.attributes(history_path, "mode") then return end
    local history = readTable(history_path)
    local seen = current and { [current.document] = true } or {}
    local paths = {}
    for _, entry in ipairs(history) do
        local path = entry.file
        if type(path) == "string" and not paths[path] then
            paths[path] = true
            local ok, snapshot = pcall(function()
                -- History keeps deleted books; that is normal, not a skip worth reporting.
                if lfs.attributes(path, "mode") ~= "file" then return end
                -- No metadata file means KOReader has no saved annotations for this book.
                local sidecar = DocSettings:findSidecarFile(path)
                if not sidecar then return end
                local data = readTable(sidecar)
                if type(data.partial_md5_checksum) == "string" and seen[data.partial_md5_checksum:lower()] then return end
                return Annotations.fromSaved(data.partial_md5_checksum, data.annotations, data.doc_pages, hash)
            end)
            if not ok then
                skipped[#skipped + 1] = path:match("[^/]+$") .. ": " .. tostring(snapshot)
            elseif snapshot then
                seen[snapshot.document] = true
                upload(snapshot, true)
            end
        end
    end
end

-- Book status by checksum from every saved sidecar in reading history.
function Library.summaries(summary)
    local found = {}
    local history_path = DataStorage:getDataDir() .. "/history.lua"
    if not lfs.attributes(history_path, "mode") then return found end
    for _, entry in ipairs(readTable(history_path)) do
        local path = entry.file
        if type(path) == "string" then
            pcall(function()
                if lfs.attributes(path, "mode") ~= "file" then return end
                local sidecar = DocSettings:findSidecarFile(path)
                if not sidecar then return end
                local data = readTable(sidecar)
                local document, status = data.partial_md5_checksum, summary(data.summary)
                if status and type(document) == "string" and #document == 32 and document:match("^%x+$") then
                    -- Copies of one book share a checksum; keep the newest status.
                    local key = document:lower()
                    if not found[key] or status.modified > found[key].modified then found[key] = status end
                end
            end)
        end
    end
    return found
end

return Library
