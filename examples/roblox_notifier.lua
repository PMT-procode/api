-- Roblox notifier for the Cloudflare Worker API.
-- Each detected title is posted as its own (Job ID, title) record.
-- The Worker encrypts the complete raw Job ID with Fernet before storing it.
--
-- SECURITY: WRITE_TOKEN is a write credential. Anyone who can read a distributed
-- client script can extract it. Use this only privately, or put a trusted relay
-- between public clients and the Worker.

local API_URL = "https://api3.trieudzvcl1082.workers.dev"
local WRITE_TOKEN = "REPLACE_WITH_WORKER_WRITE_TOKEN"

local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RS = game:GetService("ReplicatedStorage")
local Lighting = game:GetService("Lighting")

local request_fn =
    (syn and syn.request)
    or (http and http.request)
    or http_request
    or request

local activeSignals = {} -- signal key -> title
local activeTitles = {} -- title -> set of signal keys (only active signals heartbeat)
local lastFruit = nil
local lastHeartbeatAt = 0
local lastResetLogAt = 0
local warnedRequest = false
local warnedToken = false

local HEARTBEAT_SECONDS = 60
local CYCLE = 14400 -- 4 hours
local WARN = 1800 -- final 30 minutes
local RESET_LOG_INTERVAL = 30

local function normalizeTitle(value)
    return string.lower(tostring(value)):match("^%s*(.-)%s*$"):sub(1, 64)
end

local function getSea()
    local id = game.PlaceId
    if id == 2753915549 or id == 85211729168715 then return 1 end
    if id == 4442272183 or id == 79091703265657 then return 2 end
    if id == 7449423635 or id == 100117331123089 then return 3 end
    return 0
end

local function pushTitle(title)
    local normalized = normalizeTitle(title)
    if normalized == "" then return false end

    if type(request_fn) ~= "function" then
        if not warnedRequest then
            warn("[API] No HTTP request function is available in this executor")
            warnedRequest = true
        end
        return false
    end
    if not WRITE_TOKEN or WRITE_TOKEN == "" or WRITE_TOKEN == "REPLACE_WITH_WORKER_WRITE_TOKEN" then
        if not warnedToken then
            warn("[API] Set WRITE_TOKEN before sending reports")
            warnedToken = true
        end
        return false
    end

    local ok, response = pcall(function()
        return request_fn({
            Url = API_URL:gsub("/+$", "") .. "/v1/report",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
                ["Authorization"] = "Bearer " .. WRITE_TOKEN,
            },
            Body = HttpService:JSONEncode({
                job_id = game.JobId,
                title = normalized,
                place_id = game.PlaceId,
                sea = getSea(),
                players = #Players:GetPlayers(),
            }),
        })
    end)

    if not ok or not response then
        warn("[API] Push failed for title " .. normalized .. ": " .. tostring(response))
        return false
    end

    local status = tonumber(response.StatusCode or response.Status or response.status_code)
    if status and (status < 200 or status >= 300) then
        warn("[API] Rejected title " .. normalized .. " (HTTP " .. tostring(status) .. "): " .. tostring(response.Body or ""))
        return false
    end

    print(string.format("[API] Updated title=%s | sea=%d | players=%d", normalized, getSea(), #Players:GetPlayers()))
    return true
end

local function activate(signalKey, title)
    local normalized = title and normalizeTitle(title) or nil
    local previous = activeSignals[signalKey]
    if previous == normalized then return end

    if previous then
        local sources = activeTitles[previous]
        if sources then
            sources[signalKey] = nil
            if next(sources) == nil then activeTitles[previous] = nil end
        end
    end

    activeSignals[signalKey] = normalized
    if normalized then
        local sources = activeTitles[normalized]
        local wasActive = sources ~= nil
        if not sources then
            sources = {}
            activeTitles[normalized] = sources
        end
        sources[signalKey] = true
        if not wasActive then pushTitle(normalized) end
    end
end

local function check(name, condition, useResultName)
    local ok, result = pcall(condition)
    local detected = ok and result ~= nil and result ~= false
    if not detected then
        activate(name, nil)
        return
    end

    local title = name
    if useResultName and type(result) == "string" then
        title = result
    end
    activate(name, title)
end

local function heartbeatActiveTitles()
    local now = os.clock()
    if now - lastHeartbeatAt < HEARTBEAT_SECONDS then return end
    lastHeartbeatAt = now
    for title in pairs(activeTitles) do
        pushTitle(title)
    end
end

local function getFruit()
    for _, v in next, workspace:GetChildren() do
        if (v:IsA("Model") or v:IsA("Tool"))
        and v.Name:find("Fruit")
        and v.Parent
        and v:FindFirstChild("Handle") then
            return v
        end
    end
end

local function enemy(name)
    return function()
        local enemies = workspace:FindFirstChild("Enemies")
        return RS:FindFirstChild(name)
            or (enemies and enemies:FindFirstChild(name))
    end
end

local function fmt(seconds)
    seconds = math.max(0, math.floor(seconds))
    return string.format(
        "%02d:%02d:%02d",
        math.floor(seconds / 3600),
        math.floor((seconds % 3600) / 60),
        seconds % 60
    )
end

local function getResetInfo()
    local worldOrigin = workspace:FindFirstChild("_WorldOrigin")
    local locations = worldOrigin and worldOrigin:FindFirstChild("Locations")
    if not locations then return nil end

    for _, location in ipairs(locations:GetChildren()) do
        local timeIn = location:GetAttribute("TimeIn")
        if type(timeIn) == "number" then
            local elapsed = math.max(0, os.time() - timeIn)
            local remain = CYCLE - (elapsed % CYCLE)
            return elapsed, remain, location.Name
        end
    end
    return nil
end

local function checkLocalReset()
    local elapsed, remain, locationName = getResetInfo()
    local now = os.clock()

    if elapsed then
        if lastResetLogAt == 0 or now - lastResetLogAt >= RESET_LOG_INTERVAL then
            local label = remain <= WARN and "⚠️ SẮP RESET" or (remain < 3600 and "🟡" or "✅")
            print(string.format(
                "[RESET] %s | Đã chạy: %s | Còn: %s | Loc: %s",
                label, fmt(elapsed), fmt(remain), tostring(locationName)
            ))
            lastResetLogAt = now
        end
        activate("near4h", remain <= WARN and "near4h" or nil)
    else
        if lastResetLogAt == 0 or now - lastResetLogAt >= RESET_LOG_INTERVAL then
            print("[RESET] Không tìm thấy _WorldOrigin/Locations/TimeIn")
            lastResetLogAt = now
        end
        activate("near4h", nil)
    end
end

while task.wait(5) do
    local sea = getSea()

    if sea == 2 then
        check("darkbeard", enemy("Darkbeard"))
        check("cursed_captain", enemy("Cursed Captain"))

        local swordTitles = { "shizu", "oroshi", "saishi" }
        local remotes = RS:FindFirstChild("Remotes")
        local commF = remotes and remotes:FindFirstChild("CommF_")
        for i = 1, 3 do
            local title = swordTitles[i]
            check(title, function()
                if not commF then return false end
                local ok, result = pcall(commF.InvokeServer, commF, "LegendarySwordDealer", tostring(i))
                return ok and result
            end)
        end
    end

    if sea == 3 then
        check("cake_queen", enemy("Cake Queen"))
        check("rip_indra", enemy("Rip Indra"))
        check("dough_king", enemy("Dough King"))
        check("cake_prince", enemy("Cake Prince"))

        local nearCake = false
        local remotes = RS:FindFirstChild("Remotes")
        local commF = remotes and remotes:FindFirstChild("CommF_")
        if commF then
            local ok, result = pcall(function()
                return commF:InvokeServer("CakePrinceSpawner")
            end)
            if ok and type(result) == "string" then
                local length = #result
                local killString
                if length == 88 then killString = result:sub(39, 41)
                elseif length == 87 then killString = result:sub(39, 40)
                elseif length == 86 then killString = result:sub(39, 39)
                end
                local killCount = tonumber(killString)
                nearCake = killCount ~= nil and killCount <= 50
            end
        end
        check("nearcake", function() return nearCake end)

        check("tyrant_of_the_skies", enemy("Tyrant of the Skies"))
        check("soul_reaper", enemy("Soul Reaper"))
        check("elite", function()
            local enemies = workspace:FindFirstChild("Enemies")
            local elite = RS:FindFirstChild("Diablo")
                or RS:FindFirstChild("Deandre")
                or RS:FindFirstChild("Urban")
                or (enemies and enemies:FindFirstChild("Diablo"))
                or (enemies and enemies:FindFirstChild("Deandre"))
                or (enemies and enemies:FindFirstChild("Urban"))
            return elite and elite.Name or nil
        end, true)

        local worldOrigin = workspace:FindFirstChild("_WorldOrigin")
        local locations = worldOrigin and worldOrigin:FindFirstChild("Locations")
        if locations then
            check("mirage_island", function() return locations:FindFirstChild("Mirage Island") end)
            check("kitsune_island", function() return locations:FindFirstChild("Kitsune Island") end)
            check("prehistoric_island", function() return locations:FindFirstChild("Prehistoric Island") end)
        end

        local sky = Lighting:FindFirstChild("Sky")
        if sky then
            local moon = sky.MoonTextureId
            check("fullmoon", function()
                return moon == "http://www.roblox.com/asset/?id=9709149431"
            end)
            check("nearmoon", function()
                return moon == "http://www.roblox.com/asset/?id=9709149052"
            end)
        end
    end

    local fruit = getFruit()
    if fruit ~= lastFruit then
        if lastFruit then activate(lastFruit, nil) end
        lastFruit = fruit
        if fruit then activate(fruit, fruit.Name) end
    end

    checkLocalReset()
    heartbeatActiveTitles()
end
