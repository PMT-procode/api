-- Roblox job notifier for the Cloudflare Worker API.
--
-- IMPORTANT:
--   * This targets POST /v1/report (not the old /push API with API.id/API.key).
--   * The Worker requires WRITE_TOKEN. Never publish a client script containing it;
--     anyone who can read this script can reuse the token. Use a trusted relay for
--     a publicly distributed client.
--   * The Worker encrypts the entire game.JobId before storing it.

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

local active = {}
local sentFruit = {}
local reportedBosses = {}
local reportedEvents = {}

local hasReported = false
local dirty = false
local lastAttemptAt = 0
local lastSuccessAt = 0
local warnedRequest = false
local warnedToken = false

local HEARTBEAT_SECONDS = 60
local RETRY_SECONDS = 10

local CYCLE = 14400 -- 4 hours
local WARN = 1800 -- warn during the final 30 minutes
local RESET_LOG_INTERVAL = 30
local lastResetLogAt = 0
local resetEventActive = false

local function toSortedArray(set)
    local values = {}
    for value in pairs(set) do
        table.insert(values, value)
    end
    table.sort(values)
    return values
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

local function flushReport()
    local now = os.clock()
    if hasReported and now - lastSuccessAt >= HEARTBEAT_SECONDS then
        dirty = true
    end
    if not dirty then return end
    if lastAttemptAt > 0 and now - lastAttemptAt < RETRY_SECONDS then return end

    if type(request_fn) ~= "function" then
        if not warnedRequest then
            warn("[API] No HTTP request function is available in this executor")
            warnedRequest = true
        end
        return
    end
    if not WRITE_TOKEN or WRITE_TOKEN == "" or WRITE_TOKEN == "REPLACE_WITH_WORKER_WRITE_TOKEN" then
        if not warnedToken then
            warn("[API] Set WRITE_TOKEN for the Worker before sending reports")
            warnedToken = true
        end
        return
    end

    lastAttemptAt = now
    local payload = {
        job_id = game.JobId,
        place_id = game.PlaceId,
        players = #Players:GetPlayers(),
        bosses = toSortedArray(reportedBosses),
        events = toSortedArray(reportedEvents),
    }

    local ok, response = pcall(function()
        return request_fn({
            Url = API_URL:gsub("/+$", "") .. "/v1/report",
            Method = "POST",
            Headers = {
                ["Content-Type"] = "application/json",
                ["Authorization"] = "Bearer " .. WRITE_TOKEN,
            },
            Body = HttpService:JSONEncode(payload),
        })
    end)

    if not ok or not response then
        warn("[API] Report request failed: " .. tostring(response))
        return
    end

    local status = tonumber(response.StatusCode or response.Status or response.status_code)
    if status and (status < 200 or status >= 300) then
        warn("[API] Report rejected (HTTP " .. tostring(status) .. "): " .. tostring(response.Body or ""))
        return
    end

    dirty = false
    hasReported = true
    lastSuccessAt = os.clock()
end

local function send(name, category)
    local tag = string.lower(tostring(name)):sub(1, 64)
    if tag == "" then return end

    local target = category == "event" and reportedEvents or reportedBosses
    target[tag] = true
    dirty = true
end

local function check(name, condition, category, useResultName)
    local ok, result = pcall(condition)
    local detected = ok and result ~= nil and result ~= false

    if detected then
        local reportName = name
        if useResultName and type(result) == "string" then
            reportName = result
        end
        local state = string.lower(tostring(reportName))
        if active[name] ~= state then
            active[name] = state
            send(reportName, category)
        end
    else
        active[name] = nil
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

local function getSea()
    local id = game.PlaceId
    if id == 2753915549 or id == 85211729168715 then return 1 end
    if id == 4442272183 or id == 79091703265657 then return 2 end
    if id == 7449423635 or id == 100117331123089 then return 3 end
    return 0
end

local function enemy(name)
    return function()
        local enemies = workspace:FindFirstChild("Enemies")
        return RS:FindFirstChild(name)
            or (enemies and enemies:FindFirstChild(name))
    end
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

        local nearReset = remain <= WARN
        if nearReset ~= resetEventActive then
            resetEventActive = nearReset
            if nearReset then
                reportedEvents["near4h"] = true
                print("[API] Added near4h event to this server report")
            else
                reportedEvents["near4h"] = nil
                print("[API] Removed near4h event after the reset window")
            end
            dirty = true
        end
    else
        if lastResetLogAt == 0 or now - lastResetLogAt >= RESET_LOG_INTERVAL then
            print("[RESET] Không tìm thấy _WorldOrigin/Locations/TimeIn")
            lastResetLogAt = now
        end
        if resetEventActive then
            resetEventActive = false
            reportedEvents["near4h"] = nil
            dirty = true
        end
    end
end

while task.wait(5) do
    local sea = getSea()

    if sea == 2 then
        check("dark", enemy("Darkbeard"), "boss")
        check("captain", enemy("Cursed Captain"), "boss")

        local swordNames = { "Shizu", "Oroshi", "Saishi" }
        local remotes = RS:FindFirstChild("Remotes")
        local commF = remotes and remotes:FindFirstChild("CommF_")
        for i = 1, 3 do
            local swordName = swordNames[i]
            check(swordName, function()
                if not commF then return false end
                local ok, result = pcall(commF.InvokeServer, commF, "LegendarySwordDealer", tostring(i))
                return ok and result
            end, "event")
        end
    end

    if sea == 3 then
        check("mebeo", enemy("Cake Queen"), "boss")
        check("rip", enemy("Rip Indra"), "boss")
        check("doughv2", enemy("Dough King"), "boss")
        check("doughv1", enemy("Cake Prince"), "boss")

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
        check("nearcake", function() return nearCake end, "event")

        check("tyrant", enemy("Tyrant of the Skies"), "boss")
        check("reaper", enemy("Soul Reaper"), "boss")
        check("elite", function()
            local enemies = workspace:FindFirstChild("Enemies")
            local elite = RS:FindFirstChild("Diablo")
                or RS:FindFirstChild("Deandre")
                or RS:FindFirstChild("Urban")
                or (enemies and enemies:FindFirstChild("Diablo"))
                or (enemies and enemies:FindFirstChild("Deandre"))
                or (enemies and enemies:FindFirstChild("Urban"))
            return elite and elite.Name or nil
        end, "boss", true)

        local worldOrigin = workspace:FindFirstChild("_WorldOrigin")
        local locations = worldOrigin and worldOrigin:FindFirstChild("Locations")
        if locations then
            check("daobian", function() return locations:FindFirstChild("Mirage Island") end, "event")
            check("kitsune", function() return locations:FindFirstChild("Kitsune Island") end, "event")
            check("prehistoric", function() return locations:FindFirstChild("Prehistoric Island") end, "event")
        end

        local sky = Lighting:FindFirstChild("Sky")
        if sky then
            local moon = sky.MoonTextureId
            check("full_moon", function()
                return moon == "http://www.roblox.com/asset/?id=9709149431"
            end, "event")
            check("nearmoon", function()
                return moon == "http://www.roblox.com/asset/?id=9709149052"
            end, "event")
        end
    end

    local fruit = getFruit()
    if fruit and not sentFruit[fruit] then
        sentFruit[fruit] = true
        send(fruit.Name, "event")
    end

    checkLocalReset()
    flushReport()
end
