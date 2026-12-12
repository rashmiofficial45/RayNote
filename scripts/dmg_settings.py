# -*- coding: utf-8 -*-
import os

# Volume name
volume_name = 'RayNote'

# Volume format (UDZO is standard compressed disk image)
format = 'UDZO'

# Volume icon
icon = 'src-tauri/icons/icon.icns'

# Background image (1400x840 @ 144 DPI / 2x Retina for 700x420 window)
background = 'src-tauri/icons/dmg-background.png'

# Window position & size: ((x, y), (width, height))
# Center on typical desktop: x=200, y=120, width=700, height=420
window_rect = ((200, 120), (700, 420))

# Default view
default_view = 'icon-view'

# Icon styling
icon_size = 128
text_size = 13

# Clean window - hide toolbar, statusbar, sidebar, pathbar
show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False

# Files and symlinks
app_path = os.environ['RAYNOTE_APP_PATH']
if not os.path.isdir(app_path) or os.path.basename(app_path) != 'rayNote.app':
    raise FileNotFoundError("RAYNOTE_APP_PATH must select the rayNote.app bundle")

app_name = 'RayNote.app'
files = [(app_path, app_name)]

symlinks = {
    'Applications': '/Applications'
}

# Hide background and volume icon from Finder window
# Hiding the app extension would add Finder metadata to the signed bundle.
hide = [
    '.background.png',
    '.VolumeIcon.icns'
]

# Icon placement inside the 700 x 420 window
# Perfectly aligned with the glowing pedestals in dmg-background.png
icon_locations = {
    app_name: (165, 174),
    'Applications': (535, 174),
    '.background.png': (3000, 3000),
    '.VolumeIcon.icns': (3000, 3000)
}
