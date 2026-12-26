"""Mock Home Assistant modules for testing GTTC outside of HA."""
import enum
import sys
from unittest.mock import MagicMock

# Create mock homeassistant module hierarchy before any GTTC imports
ha = MagicMock()
sys.modules["homeassistant"] = ha
sys.modules["homeassistant.components"] = ha.components
sys.modules["homeassistant.components.climate"] = ha.components.climate
sys.modules["homeassistant.components.frontend"] = ha.components.frontend
sys.modules["homeassistant.components.http"] = ha.components.http
sys.modules["homeassistant.components.select"] = ha.components.select
sys.modules["homeassistant.const"] = ha.const
sys.modules["homeassistant.core"] = ha.core
sys.modules["homeassistant.exceptions"] = ha.exceptions
ha.exceptions.ConfigEntryNotReady = type("ConfigEntryNotReady", (Exception,), {})
sys.modules["homeassistant.helpers"] = ha.helpers
sys.modules["homeassistant.helpers.event"] = ha.helpers.event
sys.modules["homeassistant.helpers.storage"] = ha.helpers.storage
sys.modules["homeassistant.helpers.update_coordinator"] = ha.helpers.update_coordinator
sys.modules["homeassistant.helpers.entity_platform"] = ha.helpers.entity_platform
sys.modules["homeassistant.helpers.config_validation"] = ha.helpers.config_validation
sys.modules["homeassistant.config_entries"] = ha.config_entries

# Provide the classes/values that GTTC imports at module level


class _HVACMode(str, enum.Enum):
    OFF = "off"
    HEAT = "heat"
    COOL = "cool"
    HEAT_COOL = "heat_cool"
    AUTO = "auto"


class _HVACAction(str, enum.Enum):
    OFF = "off"
    IDLE = "idle"
    HEATING = "heating"
    COOLING = "cooling"
    PREHEATING = "preheating"
    FAN = "fan"


ha.components.climate.HVACMode = _HVACMode
ha.components.climate.HVACAction = _HVACAction
ha.components.climate.ClimateEntity = MagicMock
ha.components.climate.ClimateEntityFeature = MagicMock()
ha.const.ATTR_TEMPERATURE = "temperature"
# @callback must be a pass-through decorator, not a MagicMock that would
# replace the decorated method with a mock object.
ha.core.callback = lambda func: func
ha.const.UnitOfTemperature = MagicMock()
ha.helpers.storage.Store = MagicMock
ha.helpers.update_coordinator.DataUpdateCoordinator = type(
    "DataUpdateCoordinator", (), {"__init__": lambda self, *a, **kw: None}
)
ha.helpers.update_coordinator.UpdateFailed = Exception
ha.helpers.config_validation.string = str
