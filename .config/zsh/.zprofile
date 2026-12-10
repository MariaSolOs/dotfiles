# Homebrew variables.
eval "$(/opt/homebrew/bin/brew shellenv)"

# Make sure this stuff is in the path. Set here rather than in ~/.zshenv so
# these entries come before those that /etc/zprofile (path_helper) and
# Homebrew add.
export PATH="$HOME/.nvim/bin:$PATH" # neovim
export PATH="$HOME/.cargo/bin:$PATH" # cargo
export PATH="$HOME/.local/bin:$PATH" # Local scripts
export PATH="$HOME/go/bin:$PATH" # Go binaries
export PATH="$HOME/.npm-global/bin:$PATH" # NPM global installs
